"""Validate and download temporary public image URLs returned by model providers."""

from __future__ import annotations

import asyncio
import base64
import binascii
import re
import time
import xml.etree.ElementTree as ET
from urllib.parse import urljoin, urlsplit, urlunsplit

from app.core.public_http import public_get

MAX_IMAGE_BYTES = 64 * 1024 * 1024
MAX_IMAGE_RESPONSE_BYTES = 88 * 1024 * 1024
MAX_REFERENCE_IMAGE_BYTES = 1_500_000
MAX_IMAGE_DOWNLOAD_SECONDS = 60
MAX_IMAGE_REDIRECTS = 5


class ProviderImageError(Exception):
    pass


def validate_static_svg(image: bytes) -> None:
    try:
        xml = image.decode("utf-8-sig")
        if re.search(r"<!DOCTYPE|<!ENTITY|<\?(?!xml\s)", xml, re.I):
            raise ValueError()
        root = ET.fromstring(xml)
        namespace = "{http://www.w3.org/2000/svg}"
        if root.tag != namespace + "svg":
            raise ValueError()
        allowed = set(
            "svg a switch view g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath title desc metadata clipPath mask pattern marker linearGradient radialGradient stop filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence style".split()
        )

        def safe_css(value: str) -> bool:
            value = re.sub(r"/\*[\s\S]*?\*/", "", value)
            value = re.sub(
                r"\\([0-9a-f]{1,6}\s?|[^0-9a-f\r\n])",
                lambda match: (
                    chr(min(int(match[1].strip(), 16), 0x10FFFF))
                    if re.match(r"[0-9a-f]", match[1], re.I)
                    else match[1]
                ),
                value,
                flags=re.I,
            )
            return not re.search(
                r"\\|/\*|@(?:import|font-face|(?:-webkit-)?keyframes)\b|(?:expression|image|(?:-webkit-)?image-set)\s*\(|(?:javascript|vbscript)\s*:|-moz-binding|behavior\s*:",
                value,
                re.I,
            ) and all(
                re.fullmatch(r'\s*[\'"]?#[\w:.-]+[\'"]?\s*', target)
                for target in re.findall(r"url\s*\(([^)]*)\)", value, re.I)
            )

        for node in root.iter():
            if node.tag.removeprefix(namespace) not in allowed or not node.tag.startswith(
                namespace
            ):
                raise ValueError()
            if node.tag == namespace + "style" and not safe_css(node.text or ""):
                raise ValueError()
            for name, value in node.attrib.items():
                local = name.rsplit("}", 1)[-1]
                if (
                    local.lower().startswith("on")
                    or local == "base"
                    or local == "href"
                    and not re.fullmatch(r"#[\w:.-]+", value)
                    or not safe_css(value)
                ):
                    raise ValueError()
    except (UnicodeError, ValueError, ET.ParseError):
        raise ProviderImageError("SVG包含无效XML或不支持的活动内容。") from None


def _size_error(max_image_bytes: int) -> ProviderImageError:
    if max_image_bytes == MAX_IMAGE_BYTES:
        return ProviderImageError("模型生成图片超过64 MiB接收上限，请降低输出尺寸后重试。")
    return ProviderImageError(f"图片超过{max_image_bytes:,}字节限制。")


def image_data_url(encoded: str, *, max_image_bytes: int = MAX_IMAGE_BYTES) -> str:
    if len(encoded) > ((max_image_bytes + 2) // 3) * 4:
        raise _size_error(max_image_bytes)
    try:
        image = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise ProviderImageError("图片服务返回无效内容。") from None
    if not image:
        raise ProviderImageError("图片服务返回无效内容。")
    if len(image) > max_image_bytes:
        raise _size_error(max_image_bytes)
    if image.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif image.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif len(image) >= 12 and image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        mime = "image/webp"
    elif (
        len(image) >= 13
        and image[:6] in {b"GIF87a", b"GIF89a"}
        and any(image[6:8])
        and any(image[8:10])
    ):
        mime = "image/gif"
    elif image.lstrip(b"\xef\xbb\xbf \r\n\t").startswith((b"<svg", b"<?xml", b"<!--")):
        validate_static_svg(image)
        mime = "image/svg+xml"
    else:
        raise ProviderImageError("图片服务返回了不支持的格式。")
    return f"data:{mime};base64,{encoded}"


class ImageAddressUnavailableError(ProviderImageError):
    """Expired or inaccessible links are not transient download tickets."""


def _normalize_provider_image_url(image_url: str) -> str:
    """Normalize a provider result before the public SSRF-checked request."""
    try:
        parsed = urlsplit(image_url)
        port = parsed.port
    except ValueError:
        raise ProviderImageError("图片服务返回了无效地址。") from None
    if (
        len(image_url) > 16384
        or parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.fragment
        or port not in ({None, 80} if parsed.scheme == "http" else {None, 443})
    ):
        raise ProviderImageError("图片服务返回了无效地址。")
    if parsed.scheme == "http":
        hostname = parsed.hostname or ""
        if ":" in hostname:
            hostname = f"[{hostname}]"
        return urlunsplit(("https", hostname, parsed.path, parsed.query, ""))
    return image_url


def download_provider_image_url(
    image_url: str,
    *,
    request_get=public_get,
    max_image_bytes: int = MAX_IMAGE_BYTES,
    max_download_seconds: int = MAX_IMAGE_DOWNLOAD_SECONDS,
) -> str:
    image_url = _normalize_provider_image_url(image_url)
    deadline = time.monotonic() + max_download_seconds
    redirects = 0
    while True:
        remaining = max(0, deadline - time.monotonic())
        if remaining == 0:
            raise ProviderImageError("图片下载超时。")
        try:
            response = request_get(
                image_url,
                headers={"Accept": "image/png,image/jpeg,image/webp,image/gif,image/svg+xml"},
                timeout=min(10, remaining),
                stream=True,
            )
        except Exception:
            raise ProviderImageError("图片下载失败。") from None
        try:
            if time.monotonic() > deadline:
                raise ProviderImageError("图片下载超时。")
            if response.status_code in {301, 302, 303, 307, 308}:
                if redirects >= MAX_IMAGE_REDIRECTS:
                    raise ProviderImageError("图片重定向次数过多。")
                location = response.headers.get("Location")
                if not isinstance(location, str) or not location:
                    raise ProviderImageError("图片重定向地址无效。")
                image_url = _normalize_provider_image_url(urljoin(image_url, location))
                redirects += 1
                continue
            if response.status_code in {401, 403, 404, 410}:
                raise ImageAddressUnavailableError("供应商返回的图片地址已失效或无权访问。请从供应商记录取回原图，无需再次生图。")
            if response.status_code != 200:
                raise ProviderImageError("图片下载失败。")
            content_length = response.headers.get("Content-Length")
            if content_length:
                try:
                    length = int(content_length)
                except ValueError:
                    raise ProviderImageError("图片服务返回了无效文件大小。") from None
                if length < 1:
                    raise ProviderImageError("图片服务返回了无效文件大小。")
                if length > max_image_bytes:
                    raise _size_error(max_image_bytes)
            image = bytearray()
            for chunk in response.iter_content(chunk_size=256 * 1024):
                if time.monotonic() > deadline:
                    raise ProviderImageError("图片下载超时。")
                if chunk:
                    image.extend(chunk)
                    if len(image) > max_image_bytes:
                        raise _size_error(max_image_bytes)
            return image_data_url(
                base64.b64encode(image).decode("ascii"),
                max_image_bytes=max_image_bytes,
            )
        finally:
            response.close()


async def image_data_url_from_provider_url(image_url: str) -> str:
    try:
        return await asyncio.to_thread(download_provider_image_url, image_url)
    except ProviderImageError:
        raise
    except Exception:
        raise ProviderImageError("图片下载失败。") from None


async def receive_images(payload: dict, download, decode=image_data_url, *, accepted=False) -> dict:
    """Process each sibling independently, without repeating the paid request."""
    from app.core.image_request import image_results
    received = []
    used = 0
    failure = None
    try:
        candidates = image_results(payload)
    except ValueError:
        root = payload if isinstance(payload, dict) else {}
        pending = {"pending", "queued", "running", "processing", "in_progress", "submitted", "accepted"}
        if accepted or any(
            isinstance(status, str) and status.strip().lower() in pending
            for entry in (root, root.get("output")) if isinstance(entry, dict)
            for status in (entry.get("status"), entry.get("task_status"))
        ):
            raise ProviderImageError(
                "供应商已受理异步任务，尚未返回图片。请到供应商任务记录查看进度或下载结果，工作台不会自动重发生图请求。"
            ) from None
        raise
    for item in candidates:
        try:
            if isinstance(item.get('b64_json'), str):
                url = decode(item['b64_json'])
            elif isinstance(item.get('url'), str):
                url = await download(item['url'])
            else:
                continue
            if len(url) + used > MAX_IMAGE_RESPONSE_BYTES:
                failure = ProviderImageError("图片服务响应超出大小限制。")
                continue
            used += len(url)
            received.append(url)
        except (ProviderImageError, ValueError) as exc:
            failure = exc
    if not received:
        if failure:
            raise failure
        raise ValueError('No images returned')
    return {'data_url': received[0], **({'additional_images': received[1:]} if len(received) > 1 else {})}
