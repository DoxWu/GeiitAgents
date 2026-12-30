use std::{
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::{header::CONTENT_LENGTH, Url};

const MAX_RESPONSE_BYTES: usize = 88 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;
const MAX_REFERENCE_IMAGE_BYTES: usize = 1_500_000;
const MAX_ENCODED_IMAGE_BYTES: usize = (MAX_IMAGE_BYTES + 2) / 3 * 4;
const MAX_IMAGE_REDIRECTS: usize = 5;
const MAX_IMAGE_DOWNLOAD_TIME: Duration = Duration::from_secs(60);

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageOutput {
    pub format: Option<String>,
    pub frame_count: Option<u32>,
    pub frame_duration_ms: Option<u32>,
    pub auto_size: Option<bool>,
}

impl ImageOutput {
    fn fields(
        &self,
        model: &str,
        references: bool,
        dashscope: bool,
    ) -> Result<serde_json::Value, String> {
        let format = self.format.as_deref().unwrap_or("png");
        if !["png", "svg", "gif"].contains(&format)
            || format != "gif"
                && (self.frame_count.is_some()
                    || self.frame_duration_ms.is_some()
                    || self.auto_size == Some(true))
            || format != "png" && (references || dashscope)
        {
            return Err("IMAGE_OUTPUT_UNSUPPORTED".into());
        }
        if format == "png" {
            return Ok(serde_json::json!({}));
        }
        let lower = model.to_ascii_lowercase();
        if lower.starts_with("gpt-image-")
            && !["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]
                .iter()
                .any(|id| lower == *id || lower.starts_with(&format!("{id}-")))
            || ["qwen-", "qwen.", "wan-", "wan.", "dall-e-", "dall-e."]
                .iter()
                .any(|id| lower.starts_with(id))
        {
            return Err("IMAGE_OUTPUT_UNSUPPORTED".into());
        }
        if format == "svg" {
            return Ok(serde_json::json!({"output_format": "svg"}));
        }
        let count = self.frame_count.unwrap_or(9);
        let duration = self.frame_duration_ms.unwrap_or(200);
        if !(2..=64).contains(&count) || !(20..=2000).contains(&duration) {
            return Err("IMAGE_OUTPUT_UNSUPPORTED".into());
        }
        let mut fields = serde_json::json!({"output_format": "gif", "frame_count": count, "frame_duration_ms": duration});
        if self.auto_size == Some(true) {
            fields["size"] = serde_json::json!("auto");
        }
        Ok(fields)
    }
}

enum GeneratedImage {
    Embedded(String),
    Url(Url),
}

#[cfg(test)]
fn parse_image_result(body: &[u8], endpoint: &Url) -> Result<GeneratedImage, String> {
    parse_candidates(body, endpoint, false)?
        .into_iter()
        .next()
        .ok_or_else(|| "IMAGE_RESULT_INVALID_FORMAT".to_string())?
}

fn parse_candidates(
    body: &[u8],
    endpoint: &Url,
    accepted: bool,
) -> Result<Vec<Result<GeneratedImage, String>>, String> {
    let value: serde_json::Value = serde_json::from_slice(body).map_err(|_| {
        if accepted {
            "IMAGE_RESULT_PENDING"
        } else {
            "IMAGE_RESULT_INVALID_FORMAT"
        }
    })?;
    let mut results = Vec::new();
    if let Some(items) = value["data"].as_array() {
        for item in items.iter().take(8) {
            results.push(parse_candidate(item, endpoint));
        }
    } else if let Some(choices) = value["output"]["choices"].as_array() {
        for part in choices
            .iter()
            .filter_map(|c| c["message"]["content"].as_array())
            .flatten()
            .filter_map(|p| p["image"].as_str())
            .take(8)
        {
            results.push(parse_candidate(&serde_json::json!({"url":part}), endpoint));
        }
    }
    if results.is_empty() {
        let pending = [&value, &value["output"]].iter().any(|item| {
            ["status", "task_status"].iter().any(|key| {
                item[*key].as_str().is_some_and(|state| {
                    matches!(
                        state.trim().to_ascii_lowercase().as_str(),
                        "pending"
                            | "queued"
                            | "running"
                            | "processing"
                            | "in_progress"
                            | "submitted"
                            | "accepted"
                    )
                })
            })
        });
        if accepted || pending {
            return Err("IMAGE_RESULT_PENDING".into());
        }
        return Err("IMAGE_RESULT_INVALID_FORMAT".into());
    }
    Ok(results)
}

fn parse_candidate(image: &serde_json::Value, endpoint: &Url) -> Result<GeneratedImage, String> {
    if let Some(encoded) = image["b64_json"].as_str() {
        if encoded.len() > MAX_ENCODED_IMAGE_BYTES {
            return Err("IMAGE_RESULT_TOO_LARGE".into());
        }
        if encoded.is_empty() {
            return Err("IMAGE_RESULT_INVALID_FORMAT".into());
        }
        return Ok(GeneratedImage::Embedded(encoded.into()));
    }
    let value = image["url"]
        .as_str()
        .filter(|url| !url.is_empty() && url.len() <= 16_384)
        .ok_or("IMAGE_RESULT_INVALID_FORMAT")?;
    let url = endpoint
        .join(value)
        .map_err(|_| "IMAGE_RESULT_DOWNLOAD_FAILED")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
        || !["https", "http"].contains(&url.scheme())
    {
        return Err("IMAGE_RESULT_DOWNLOAD_FAILED".into());
    }
    let url = prepare_image_url(url, endpoint).map_err(|_| "IMAGE_RESULT_DOWNLOAD_FAILED")?;
    Ok(GeneratedImage::Url(url))
}

fn local_origin(url: &Url) -> bool {
    ["localhost", "127.0.0.1", "[::1]"].contains(&url.host_str().unwrap_or(""))
}

fn same_local_origin(url: &Url, endpoint: &Url) -> bool {
    local_origin(endpoint)
        && url.scheme() == endpoint.scheme()
        && url.host_str() == endpoint.host_str()
        && url.port_or_known_default() == endpoint.port_or_known_default()
}

fn prepare_image_url(mut url: Url, endpoint: &Url) -> Result<Url, String> {
    if !same_local_origin(&url, endpoint) && url.scheme() == "http" {
        if url.port() == Some(80) {
            url.set_port(None).map_err(|_| "Invalid image port")?;
        }
        url.set_scheme("https")
            .map_err(|_| "Invalid image URL scheme")?;
    }
    validate_image_url(&url, endpoint)?;
    Ok(url)
}

fn validate_image_url(url: &Url, endpoint: &Url) -> Result<(), String> {
    if same_local_origin(url, endpoint) {
        return Ok(());
    }
    if url.scheme() != "https" || url.port_or_known_default() != Some(443) {
        return Err("Image URL must use public HTTPS".into());
    }
    if let Ok(ip) = url
        .host_str()
        .unwrap_or("")
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
    {
        if !public_address(ip) {
            return Err("Image host is not public".into());
        }
    }
    Ok(())
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let octets = ip.octets();
            let second = octets[1];
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_broadcast()
                || ip.is_unspecified()
                || ip.is_multicast()
                || octets[0] == 0
                || octets[0] == 100 && (64..=127).contains(&second)
                || octets[0] == 192
                    && (octets[1] == 0
                        || octets[1] == 88 && octets[2] == 99
                        || octets[1] == 0 && octets[2] == 2)
                || octets[0] == 198
                    && ((18..=19).contains(&second) || second == 51 && octets[2] == 100)
                || octets[0] == 203 && second == 0 && octets[2] == 113
                || octets[0] >= 224)
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            segments[0] & 0xe000 == 0x2000
                && !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip.is_multicast()
                && !ip.is_unique_local()
                && !ip.is_unicast_link_local()
                && !(segments[0] == 0x2001 && segments[1] == 0x0db8)
        }
    }
}

async fn download_image(url: Url, endpoint: &Url) -> Result<Vec<u8>, String> {
    let deadline = Instant::now() + MAX_IMAGE_DOWNLOAD_TIME;
    let mut url = url;
    let mut redirects = 0;
    loop {
        url = prepare_image_url(url, endpoint)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("Image download timed out".into());
        }
        let same_local_origin = same_local_origin(&url, endpoint);
        let host = url
            .host_str()
            .ok_or("Invalid image host")?
            .trim_matches(['[', ']'])
            .to_owned();
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5).min(remaining))
            .timeout(remaining);

        if !same_local_origin {
            let port = url.port_or_known_default().ok_or("Invalid image port")?;
            if let Ok(ip) = host.parse::<IpAddr>() {
                if !public_address(ip) {
                    return Err("Image host is not public".into());
                }
            } else {
                let lookup_timeout =
                    Duration::from_secs(5).min(deadline.saturating_duration_since(Instant::now()));
                let addresses: Vec<SocketAddr> = tokio::time::timeout(
                    lookup_timeout,
                    tokio::net::lookup_host((host.as_str(), port)),
                )
                .await
                .map_err(|_| "Image host lookup timed out")?
                .map_err(|_| "Image host lookup failed")?
                .collect();
                if addresses.is_empty()
                    || addresses
                        .iter()
                        .any(|address| !public_address(address.ip()))
                {
                    return Err("Image host is not public".into());
                }
                builder = builder.resolve_to_addrs(&host, &addresses);
            }
        }

        let request_timeout = deadline.saturating_duration_since(Instant::now());
        if request_timeout.is_zero() {
            return Err("Image download timed out".into());
        }
        let client = builder
            .timeout(request_timeout)
            .build()
            .map_err(|_| "Image client unavailable")?;
        let mut response = client
            .get(url.clone())
            .header(
                "Accept",
                "image/png,image/jpeg,image/webp,image/gif,image/svg+xml",
            )
            .send()
            .await
            .map_err(|_| "Image download failed")?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            if redirects >= MAX_IMAGE_REDIRECTS {
                return Err("Too many image redirects".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .filter(|value| !value.is_empty())
                .ok_or("Image redirect has no location")?;
            let next_url = url.join(location).map_err(|_| "Invalid image redirect")?;
            url = prepare_image_url(next_url, endpoint)?;
            redirects += 1;
            continue;
        }
        if matches!(response.status().as_u16(), 401 | 403 | 404 | 410) {
            return Err("IMAGE_RESULT_EXPIRED".into());
        }
        if response.status() != reqwest::StatusCode::OK {
            return Err("Image download failed".into());
        }
        if response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok())
            .is_some_and(|length| length == 0 || length > MAX_IMAGE_BYTES)
        {
            return Err("IMAGE_RESULT_TOO_LARGE".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Invalid image response")?
        {
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return Err("IMAGE_RESULT_TOO_LARGE".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() || generated_image_mime(&bytes).is_none() {
            return Err("IMAGE_RESULT_INVALID_FORMAT".into());
        }
        return Ok(bytes);
    }
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn validate_generated_image(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("IMAGE_RESULT_TOO_LARGE".into());
    }
    generated_image_mime(bytes).ok_or_else(|| "IMAGE_RESULT_INVALID_FORMAT".into())
}

// Full SVG XML and active-content validation is performed in the frontend before
// a native result can be previewed, saved or downloaded. Reference inputs stay raster.
fn generated_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if let Some(mime) = image_mime(bytes) {
        return Some(mime);
    }
    if bytes.len() >= 13
        && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
        && bytes[6..8].iter().any(|v| *v != 0)
        && bytes[8..10].iter().any(|v| *v != 0)
    {
        return Some("image/gif");
    }
    if let Ok(xml) = std::str::from_utf8(bytes) {
        let xml = xml.trim_start_matches('\u{feff}').trim_start();
        if xml.starts_with("<svg") || xml.starts_with("<?xml") || xml.starts_with("<!--") {
            return Some("image/svg+xml");
        }
    }
    None
}

pub fn validate_size(size: &str) -> Result<(), String> {
    let dimensions: Vec<&str> = size.split('x').collect();
    if dimensions.len() != 2
        || dimensions.iter().any(|value| {
            value.is_empty()
                || !value.bytes().all(|c| c.is_ascii_digit())
                || value.parse::<u32>().map_or(true, |n| {
                    !(512..=4096).contains(&n) || n % 16 != 0 || n.to_string() != *value
                })
        })
    {
        return Err("Invalid image size".into());
    }
    Ok(())
}

fn reference_bytes(references: &[String]) -> Result<Vec<(&'static str, Vec<u8>)>, String> {
    if references.len() > 2 {
        return Err("Invalid reference images".into());
    }
    references
        .iter()
        .map(|image| {
            if image.len() > 2_000_050 {
                return Err("Invalid reference images".into());
            }
            let (header, encoded) = image.split_once(',').ok_or("Invalid reference images")?;
            let mime = match header {
                "data:image/png;base64" => "image/png",
                "data:image/jpeg;base64" => "image/jpeg",
                "data:image/webp;base64" => "image/webp",
                _ => return Err("Invalid reference images".into()),
            };
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|_| "Invalid reference images")?;
            if bytes.is_empty()
                || bytes.len() > MAX_REFERENCE_IMAGE_BYTES
                || image_mime(&bytes) != Some(mime)
            {
                return Err("Invalid reference images".into());
            }
            Ok((mime, bytes))
        })
        .collect()
}

fn dashscope_endpoint(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    [
        "dashscope.aliyuncs.com",
        "dashscope-intl.aliyuncs.com",
        "dashscope-us.aliyuncs.com",
    ]
    .contains(&host)
        || [
            ".cn-beijing.maas.aliyuncs.com",
            ".ap-southeast-1.maas.aliyuncs.com",
        ]
        .iter()
        .any(|suffix| {
            host.strip_suffix(suffix).is_some_and(|prefix| {
                !prefix.is_empty()
                    && prefix
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            })
        })
}

fn image_request(
    client: &reqwest::Client,
    mut url: Url,
    model: &str,
    prompt: &str,
    size: &str,
    references: &[String],
    output: &ImageOutput,
) -> Result<reqwest::RequestBuilder, String> {
    let images = reference_bytes(references)?;
    let fields = output.fields(model, !references.is_empty(), dashscope_endpoint(&url))?;
    if dashscope_endpoint(&url) {
        url.set_path("/api/v1/services/aigc/multimodal-generation/generation");
        let mut content: Vec<serde_json::Value> = references
            .iter()
            .map(|image| serde_json::json!({"image": image}))
            .collect();
        content.push(serde_json::json!({"text": prompt}));
        return Ok(client.post(url).json(&serde_json::json!({ "model": model, "input": {"messages": [{"role": "user", "content": content}]},
            "parameters": {"n": 1, "size": size.replace('x', "*"), "prompt_extend": false, "watermark": false} })));
    }
    if images.is_empty() {
        let mut body =
            serde_json::json!({ "model": model, "prompt": prompt, "n": 1, "size": size });
        if !model.to_ascii_lowercase().starts_with("gpt-image-") {
            body["response_format"] = serde_json::json!("b64_json");
        }
        for (key, value) in fields.as_object().unwrap() {
            body[key] = value.clone();
        }
        return Ok(client.post(url).json(&body));
    }
    let path = url
        .path()
        .strip_suffix("images/generations")
        .ok_or("Invalid image endpoint")?
        .to_owned();
    url.set_path(&format!("{path}images/edits"));
    // Bounded multipart with fixed field/filenames; avoid adding platform dependencies.
    // Ensure the delimiter cannot occur in user text or decoded image bytes.
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut sequence = 0;
    let boundary = loop {
        let candidate = format!("geiit-image-{nonce:x}-{sequence}");
        if !model.contains(&candidate)
            && !prompt.contains(&candidate)
            && images.iter().all(|(_, bytes)| {
                !bytes
                    .windows(candidate.len())
                    .any(|part| part == candidate.as_bytes())
            })
        {
            break candidate;
        }
        sequence += 1;
    };
    let mut body = Vec::new();
    for (field, value) in [
        ("model", model),
        ("prompt", prompt),
        ("n", "1"),
        ("size", size),
        ("response_format", "b64_json"),
    ] {
        if field == "response_format" && model.to_ascii_lowercase().starts_with("gpt-image-") {
            continue;
        }
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    for (index, (mime, bytes)) in images.iter().enumerate() {
        let field = if images.len() == 1 {
            "image"
        } else {
            "image[]"
        };
        let extension = if *mime == "image/jpeg" {
            "jpg"
        } else {
            &mime[6..]
        };
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"reference-{}.{extension}\"\r\nContent-Type: {mime}\r\n\r\n", index + 1).as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok(client
        .post(url)
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body))
}

fn provider_error(status: u16, body: &[u8], references: bool) -> &'static str {
    let value: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let code = value["code"]
        .as_str()
        .or_else(|| value["error"]["code"].as_str());
    if code == Some("AllocationQuota.FreeTierOnly") {
        return "IMAGE_EDIT_QUOTA";
    }
    match status {
        401 | 403 => "IMAGE_AUTH_REJECTED",
        429 => "IMAGE_RATE_LIMIT",
        400 | 422 => "IMAGE_REQUEST_REJECTED",
        404 | 405 | 415 if references => "IMAGE_REFERENCE_UNSUPPORTED",
        _ => "Image generation failed",
    }
}

pub async fn generate(
    url: Url,
    api_key: String,
    model: String,
    prompt: String,
    size: String,
    references: Vec<String>,
    output: ImageOutput,
) -> Result<serde_json::Value, String> {
    validate_size(&size)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(115))
        .build()
        .map_err(|_| "Image client unavailable")?;
    let mut request = image_request(
        &client,
        url.clone(),
        &model,
        &prompt,
        &size,
        &references,
        &output,
    )?;
    if !api_key.is_empty() {
        request = request.bearer_auth(api_key);
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "Image generation failed")?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Invalid image response")?
    {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("IMAGE_RESPONSE_TOO_LARGE".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(provider_error(status.as_u16(), &bytes, !references.is_empty()).into());
    }
    let provider_endpoint = url;
    let candidates = parse_candidates(&bytes, &provider_endpoint, status.as_u16() == 202)?;
    drop(bytes);
    let mut results = Vec::new();
    let mut total = 0;
    let mut error = "IMAGE_RESULT_INVALID_FORMAT".to_owned();
    for candidate in candidates {
        let image = match candidate {
            Ok(item) => item,
            Err(e) => {
                error = e;
                continue;
            }
        };
        match receive_candidate(image, &provider_endpoint).await {
            Ok(encoded) if total + encoded.len() <= MAX_RESPONSE_BYTES => {
                total += encoded.len();
                results.push(encoded);
            }
            Ok(_) => error = "IMAGE_RESPONSE_TOO_LARGE".into(),
            Err(e) => error = e,
        }
    }
    match results.len() {
        0 => Err(error),
        1 => Ok(serde_json::Value::String(results.remove(0))),
        _ => Ok(serde_json::Value::Array(
            results.into_iter().map(serde_json::Value::String).collect(),
        )),
    }
}

async fn receive_candidate(
    image: GeneratedImage,
    provider_endpoint: &Url,
) -> Result<String, String> {
    match image {
        GeneratedImage::Embedded(encoded) => {
            let bytes = STANDARD
                .decode(&encoded)
                .map_err(|_| "IMAGE_RESULT_INVALID_FORMAT")?;
            validate_generated_image(&bytes)?;
            Ok(encoded)
        }
        GeneratedImage::Url(image_url) => {
            let bytes = download_image(image_url, provider_endpoint)
                .await
                .map_err(|error| match error.as_str() {
                    "IMAGE_RESULT_TOO_LARGE"
                    | "IMAGE_RESULT_INVALID_FORMAT"
                    | "IMAGE_RESULT_EXPIRED" => error,
                    _ => "IMAGE_RESULT_DOWNLOAD_FAILED".into(),
                })?;
            validate_generated_image(&bytes)?;
            Ok(STANDARD.encode(bytes))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn svg_and_gif_use_documented_generation_fields() {
        let client = reqwest::Client::new();
        for format in ["svg", "gif"] {
            let output = ImageOutput {
                format: Some(format.into()),
                auto_size: Some(format == "gif"),
                ..Default::default()
            };
            let request = image_request(
                &client,
                Url::parse("https://api.openai.com/v1/images/generations").unwrap(),
                "gpt-image-2.6-flare",
                "synthetic",
                "1024x1024",
                &[],
                &output,
            )
            .unwrap()
            .build()
            .unwrap();
            let body: serde_json::Value =
                serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body["output_format"], format);
            assert!(body.get("response_format").is_none());
            if format == "gif" {
                assert_eq!(body["size"], "auto");
                assert_eq!(body["frame_count"], 9);
                assert_eq!(body["frame_duration_ms"], 200);
            } else {
                assert!(body.get("frame_count").is_none());
            }
            assert!(output.fields("gpt-image-2.6-flare", true, false).is_err());
        }
    }

    #[test]
    fn extended_results_are_separate_from_reference_formats() {
        for bytes in [
            b"GIF89a\x01\x00\x01\x00\x80\x00\x00".as_slice(),
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".as_slice(),
        ] {
            assert!(validate_generated_image(bytes).is_ok());
            assert!(image_mime(bytes).is_none());
        }
        assert!(ImageOutput {
            format: Some("gif".into()),
            frame_count: Some(65),
            ..Default::default()
        }
        .fields("gpt-image-2.6-flare", false, false)
        .is_err());
    }

    fn reference() -> String {
        format!(
            "data:image/png;base64,{}",
            STANDARD.encode(b"\x89PNG\r\n\x1a\n")
        )
    }

    #[test]
    fn sends_original_reference_bytes_in_multipart_edits() {
        let client = reqwest::Client::new();
        for count in [1, 2] {
            let endpoint = Url::parse("http://127.0.0.1:9001/v1/images/generations").unwrap();
            let request = image_request(
                &client,
                endpoint,
                "edit",
                "keep subject",
                "1536x864",
                &vec![reference(); count],
                &ImageOutput::default(),
            )
            .unwrap()
            .build()
            .unwrap();
            assert_eq!(
                request.url().as_str(),
                "http://127.0.0.1:9001/v1/images/edits"
            );
            assert!(request.headers()["content-type"]
                .to_str()
                .unwrap()
                .starts_with("multipart/form-data; boundary="));
            let body = request.body().unwrap().as_bytes().unwrap();
            assert_eq!(
                body.windows(8)
                    .filter(|part| *part == b"\x89PNG\r\n\x1a\n")
                    .count(),
                count
            );
            let text = String::from_utf8_lossy(body);
            assert!(text.contains(if count == 1 {
                "name=\"image\""
            } else {
                "name=\"image[]\""
            }));
            assert!(text.contains("1536x864") && text.contains("keep subject"));
        }
    }

    #[test]
    fn sends_qwen_reference_data_to_the_same_official_origin() {
        let client = reqwest::Client::new();
        let endpoint = Url::parse(
            "https://ws-fixture.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations",
        )
        .unwrap();
        let request = image_request(
            &client,
            endpoint,
            "qwen-image-3.0-pro",
            "keep subject",
            "1536x864",
            &[reference(), reference()],
            &ImageOutput::default(),
        )
        .unwrap()
        .build()
        .unwrap();
        assert_eq!(request.url().as_str(), "https://ws-fixture.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            body["input"]["messages"][0]["content"],
            serde_json::json!([{"image": reference()}, {"image": reference()}, {"text": "keep subject"}])
        );
        assert_eq!(body["parameters"]["size"], "1536*864");
        let result = parse_image_result(br#"{"output":{"choices":[{"message":{"content":[{"image":"https://cdn.example/result.png"}]}}]}}"#, request.url()).unwrap();
        assert!(
            matches!(result, GeneratedImage::Url(url) if url.host_str() == Some("cdn.example"))
        );
        assert!(!dashscope_endpoint(
            &Url::parse("https://dashscope.aliyuncs.com.evil.example/v1").unwrap()
        ));
    }

    #[test]
    fn sends_text_only_4k_to_the_native_dashscope_endpoint() {
        let client = reqwest::Client::new();
        let endpoint =
            Url::parse("https://dashscope.aliyuncs.com/compatible-mode/v1/images/generations")
                .unwrap();
        let request = image_request(
            &client,
            endpoint,
            "qwen-image-3.0-pro",
            "synthetic 4K scene",
            "3840x2160",
            &[],
            &ImageOutput::default(),
        )
        .unwrap()
        .build()
        .unwrap();
        assert_eq!(
            request.url().as_str(),
            "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
        );
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            body["input"]["messages"][0]["content"],
            serde_json::json!([{"text": "synthetic 4K scene"}])
        );
        assert_eq!(body["parameters"]["size"], "3840*2160");
    }

    #[test]
    fn rejects_mismatched_oversized_and_excessive_references() {
        assert!(reference_bytes(&vec![reference(); 3]).is_err());
        assert!(reference_bytes(&[reference().replace("image/png", "image/jpeg")]).is_err());
        assert!(reference_bytes(&["https://cdn.example/input.png".into()]).is_err());
        assert!(reference_bytes(&[format!(
            "data:image/png;base64,{}",
            STANDARD.encode(vec![0u8; MAX_IMAGE_BYTES + 1])
        )])
        .is_err());
    }

    #[test]
    fn accepts_generated_images_above_upload_limit_but_under_workspace_limit() {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.resize(25_000_000, 0);
        assert_eq!(validate_generated_image(&bytes), Ok("image/png"));
        bytes.resize(MAX_IMAGE_BYTES + 1, 0);
        assert_eq!(
            validate_generated_image(&bytes),
            Err("IMAGE_RESULT_TOO_LARGE".into())
        );
        assert_eq!(
            validate_generated_image(b"not an image"),
            Err("IMAGE_RESULT_INVALID_FORMAT".into())
        );
    }

    #[test]
    fn maps_only_fixed_provider_errors() {
        assert_eq!(
            provider_error(
                403,
                br#"{"code":"AllocationQuota.FreeTierOnly","message":"secret"}"#,
                true
            ),
            "IMAGE_EDIT_QUOTA"
        );
        assert_eq!(
            provider_error(404, b"secret", true),
            "IMAGE_REFERENCE_UNSUPPORTED"
        );
        assert_eq!(
            provider_error(500, b"secret", true),
            "Image generation failed"
        );
        assert_eq!(
            provider_error(422, br#"{"message":"secret"}"#, false),
            "IMAGE_REQUEST_REJECTED"
        );
    }

    #[test]
    fn validates_dimensions_before_provider_requests() {
        for size in [
            "1024x1024",
            "1536x864",
            "864x1536",
            "2048x2048",
            "3840x2160",
            "4096x4096",
        ] {
            assert!(validate_size(size).is_ok());
        }
        for size in [
            "1x1",
            "1025x1024",
            "4112x1024",
            "1024x1024x1",
            " 1024x1024",
            "0512x1024",
        ] {
            assert!(validate_size(size).is_err());
        }
    }

    #[test]
    fn reports_pending_without_exposing_provider_details_and_prefers_ready_results() {
        let endpoint = Url::parse("https://models.example/v1/images/generations").unwrap();
        for (body, accepted) in [
            ("", true),
            (
                r#"{"output":{"task_status":"PENDING","task_id":"opaque"}}"#,
                false,
            ),
            (r#"{"status":"in_progress"}"#, false),
        ] {
            assert_eq!(
                parse_candidates(body.as_bytes(), &endpoint, accepted)
                    .err()
                    .as_deref(),
                Some("IMAGE_RESULT_PENDING")
            );
        }
        let ready = br#"{"status":"queued","data":[{"b64_json":"aGVsbG8="}]}"#;
        assert!(parse_candidates(ready, &endpoint, true).unwrap()[0].is_ok());
    }

    #[test]
    fn accepts_valid_siblings_when_one_result_is_invalid() {
        let endpoint = Url::parse("https://models.example/v1/images/generations").unwrap();
        let items = parse_candidates(
            br#"{"data":[{}, {"b64_json":"aGVsbG8="},{"url":"https://cdn.example/image"}]}"#,
            &endpoint,
            false,
        )
        .unwrap();
        assert_eq!(items.len(), 3);
        assert!(items[0].is_err() && items[1].is_ok() && items[2].is_ok());
    }

    #[test]
    fn parses_embedded_and_url_image_results() {
        let endpoint = Url::parse("https://models.example/v1/images/generations").unwrap();
        let embedded =
            parse_image_result(br#"{"data":[{"b64_json":"aGVsbG8="}]}"#, &endpoint).unwrap();
        assert!(matches!(embedded, GeneratedImage::Embedded(value) if value == "aGVsbG8="));
        let linked = parse_image_result(
            br#"{"data":[{"url":"https://images.example/result?sig=test"}]}"#,
            &endpoint,
        )
        .unwrap();
        assert!(
            matches!(linked, GeneratedImage::Url(value) if value.host_str() == Some("images.example"))
        );
        let upgraded = parse_image_result(
            br#"{"data":[{"url":"http://images.example:80/result?sig=test"}]}"#,
            &endpoint,
        )
        .unwrap();
        assert!(matches!(upgraded, GeneratedImage::Url(value)
            if value.scheme() == "https" && value.port().is_none() && value.host_str() == Some("images.example")));
    }

    #[test]
    fn rejects_private_and_insecure_image_urls() {
        let endpoint = Url::parse("https://models.example/v1/images/generations").unwrap();
        for value in [
            r#"{"data":[{"url":"http://127.0.0.1/private"}]}"#,
            r#"{"data":[{"url":"https://127.0.0.1/result"}]}"#,
        ] {
            assert!(parse_image_result(value.as_bytes(), &endpoint).is_err());
        }
        assert!(!public_address("10.0.0.1".parse().unwrap()));
        assert!(image_mime(b"\x89PNG\r\n\x1a\n").is_some());
        assert!(image_mime(b"not an image").is_none());
    }

    #[test]
    fn upgrades_external_http_redirects_but_keeps_configured_loopback_http() {
        let remote_endpoint = Url::parse("https://models.example/v1/images/generations").unwrap();
        let upgraded = prepare_image_url(
            Url::parse("http://images.example:80/result.png").unwrap(),
            &remote_endpoint,
        )
        .unwrap();
        assert_eq!(upgraded.as_str(), "https://images.example/result.png");

        let local_endpoint = Url::parse("http://127.0.0.1:11434/v1/images/generations").unwrap();
        let local_result = Url::parse("http://127.0.0.1:11434/result.png").unwrap();
        assert_eq!(
            prepare_image_url(local_result.clone(), &local_endpoint).unwrap(),
            local_result
        );
        assert!(prepare_image_url(
            Url::parse("http://127.0.0.1:11435/result.png").unwrap(),
            &local_endpoint,
        )
        .is_err());
    }

    #[tokio::test]
    async fn downloads_an_image_from_the_configured_local_model_origin() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            thread,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let _ = stream.read(&mut request).unwrap();
            let image = b"\x89PNG\r\n\x1a\n";
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                image.len()
            )
            .unwrap();
            stream.write_all(image).unwrap();
        });
        let endpoint = Url::parse(&format!("http://{address}/v1/images/generations")).unwrap();
        let image_url = endpoint.join("/generated.png").unwrap();

        let downloaded = download_image(image_url, &endpoint).await.unwrap();

        server.join().unwrap();
        assert_eq!(downloaded, b"\x89PNG\r\n\x1a\n");
    }

    #[tokio::test]
    async fn follows_a_validated_local_image_redirect() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            thread,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 1024];
                let length = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..length]);
                if request.starts_with("GET /redirect.png ") {
                    write!(
                        stream,
                        "HTTP/1.1 302 Found\r\nLocation: /final.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                } else {
                    assert!(request.starts_with("GET /final.png "));
                    let image = b"\x89PNG\r\n\x1a\n";
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        image.len()
                    )
                    .unwrap();
                    stream.write_all(image).unwrap();
                }
            }
        });
        let endpoint = Url::parse(&format!("http://{address}/v1/images/generations")).unwrap();
        let image_url = endpoint.join("/redirect.png").unwrap();

        let downloaded = download_image(image_url, &endpoint).await.unwrap();

        server.join().unwrap();
        assert_eq!(downloaded, b"\x89PNG\r\n\x1a\n");
    }

    #[tokio::test]
    async fn rejects_a_redirect_outside_the_configured_local_origin() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            thread,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let _ = stream.read(&mut request).unwrap();
            write!(
                stream,
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/final.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                address.port() + 1
            )
            .unwrap();
        });
        let endpoint = Url::parse(&format!("http://{address}/v1/images/generations")).unwrap();
        let image_url = endpoint.join("/redirect.png").unwrap();

        assert!(download_image(image_url, &endpoint).await.is_err());
        server.join().unwrap();
    }
}
