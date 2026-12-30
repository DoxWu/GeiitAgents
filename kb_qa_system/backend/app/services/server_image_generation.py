"""Server-configured, bounded OpenAI-compatible image generation."""

from __future__ import annotations

import asyncio
import json
import secrets
from hashlib import sha256
from urllib.parse import urlsplit

import httpx

from app.core.image_request import (
    image_error_message,
    image_request_options,
    image_target,
    validate_reference_images,
)
from app.core.model_provider.config_loader import ConfigLoader
from app.core.provider_image import (
    MAX_IMAGE_BYTES,
    MAX_IMAGE_DOWNLOAD_SECONDS,
    MAX_IMAGE_RESPONSE_BYTES,
    ImageAddressUnavailableError,
    download_provider_image_url,
    receive_images,
)
from app.core.provider_image import (
    ProviderImageError as ImageGenerationError,
)
from app.core.provider_image import (
    image_data_url as _image_data_url,
)
from app.core.public_http import public_get
from app.core.redis import RedisManager
from app.schemas.image_generation import validate_image_size

MAX_RESPONSE_BYTES = MAX_IMAGE_RESPONSE_BYTES


def configured_image_endpoints() -> list[dict[str, str]]:
    return [
        {"id": endpoint.name, "model": endpoint.model}
        for endpoint in ConfigLoader.load().providers.get("image_generation", [])
        if endpoint.enabled and endpoint.model and endpoint.api_key and endpoint.api_base
    ]


def _generation_url(base_url: str, resource: str = "images/generations") -> str:
    parsed = urlsplit(base_url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in {None, 443}
        or parsed.query
        or parsed.fragment
    ):
        raise ImageGenerationError("生图 API 地址必须为有效 HTTPS 地址。")
    return base_url.rstrip("/") + "/" + resource


def _download_provider_image_url(image_url: str) -> str:
    return download_provider_image_url(
        image_url,
        request_get=public_get,
        max_image_bytes=MAX_IMAGE_BYTES,
        max_download_seconds=MAX_IMAGE_DOWNLOAD_SECONDS,
    )


async def _image_data_url_from_provider_url(image_url: str) -> str:
    try:
        return await asyncio.to_thread(_download_provider_image_url, image_url)
    except ImageGenerationError:
        raise
    except Exception:
        raise ImageGenerationError("图片下载失败。") from None


def _recovery_key(user_id: int, ticket: str) -> str:
    return f"image-recovery:{user_id}:{sha256(ticket.encode()).hexdigest()}"


async def recover_server_image(user_id: int, ticket: str) -> dict:
    key = _recovery_key(user_id, ticket)
    saved = RedisManager.get(key)
    if not isinstance(saved, dict) or not isinstance(saved.get('url'), str) or not saved['url']:
        raise ImageGenerationError('图片取回凭据已失效。请先在供应商控制台核对结果。')
    # Keep the original single-URL ticket readable across a rolling upgrade.
    links = [saved['url']]
    if isinstance(saved.get('additional_urls'), list):
        links.extend(url for url in saved['additional_urls'][:7] if isinstance(url, str) and url)
    results = await receive_images(
        {'data': [{'url': link} for link in links]}, _image_data_url_from_provider_url
    )
    RedisManager.delete(key)
    return {**results, 'model': saved['model']}


async def generate_server_image(
    endpoint_id: str,
    prompt: str,
    size: str = "1024x1024",
    reference_images: list[str] | None = None,
    output_format: str | None = None,
    frame_count: int | None = None,
    frame_duration_ms: int | None = None,
    *, user_id: int | None = None, fallback_id: str | None = None,
) -> dict[str, str]:
    if len(prompt.strip()) == 0 or len(prompt) > 6000:
        raise ImageGenerationError("最终生图提示词需要1–6000个字符。")
    try:
        if size != "auto" or output_format != "gif":
            validate_image_size(size)
        reference_images = validate_reference_images(
            [] if reference_images is None else reference_images
        )
    except ValueError:
        raise ImageGenerationError("图片尺寸或参考图片无效。") from None
    endpoints = [
        endpoint
        for endpoint in ConfigLoader.load().providers.get("image_generation", [])
        if endpoint.enabled and endpoint.model and endpoint.api_key and endpoint.api_base
    ]
    start = next(
        (index for index, endpoint in enumerate(endpoints) if endpoint.name == endpoint_id), None
    )
    if start is None:
        raise ImageGenerationError("所选服务端生图模型不可用。")

    failure = "生图请求失败，请检查模型配置或稍后重试。"
    authorized = [endpoints[start]]
    if fallback_id:
        backup = next((e for e in endpoints[start + 1:] if e.name == fallback_id), None)
        if backup is None:
            raise ImageGenerationError('备用生图连接已变化，请重新选择。')
        authorized.append(backup)
    for endpoint in authorized:
        try:
            base, resource, dashscope = image_target(endpoint.api_base, reference_images)
            url = _generation_url(base, resource)
            try:
                options = image_request_options(
                    endpoint.model,
                    prompt.strip(),
                    size,
                    reference_images,
                    dashscope,
                    output_format,
                    frame_count,
                    frame_duration_ms,
                )
            except ValueError as exc:
                failure = str(exc)
                continue
            timeout = httpx.Timeout(115.0, connect=5.0)
            async with httpx.AsyncClient(
                timeout=timeout, follow_redirects=False, trust_env=False
            ) as client:
                async with client.stream(
                    "POST",
                    url,
                    headers={"Authorization": f"Bearer {endpoint.api_key}"},
                    **options,
                ) as response:
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > MAX_RESPONSE_BYTES:
                            raise ImageGenerationError("图片服务响应超出大小限制。")
            try:
                payload = json.loads(body)
            except ValueError:
                payload = {}
            if response.status_code < 200 or response.status_code >= 300:
                failure = image_error_message(response.status_code, payload, bool(reference_images))
                if response.status_code in {400, 401, 403, 404, 405, 415, 422, 429}:
                    continue  # Explicit refusal, and only to a separately authorized endpoint.
                raise ImageGenerationError(f"{endpoint.model}：请求结果不明，未再次生成。请先核对供应商记录。")
            retry_urls = []

            async def download(url, failures=retry_urls):
                try:
                    return await _image_data_url_from_provider_url(url)
                except ImageAddressUnavailableError:
                    raise
                except ImageGenerationError:
                    if len(url) <= 16384:
                        failures.append(url)
                    raise

            try:
                results = await receive_images(
                    payload, download, _image_data_url, accepted=response.status_code == 202
                )
            except ImageGenerationError:
                ticket = secrets.token_urlsafe(32)
                if user_id and retry_urls and RedisManager.set(
                    _recovery_key(user_id, ticket),
                    {"url": retry_urls[0], "additional_urls": retry_urls[1:8], "model": endpoint.model},
                    ttl=600,
                ):
                    return {"recovery_ticket": ticket, "model": endpoint.model}
                if retry_urls:
                    raise ImageGenerationError("供应商已返回图片，但未能下载。请核对供应商记录，未重复生成。") from None
                raise
            return {**results, "model": endpoint.model}
        except ImageGenerationError:
            raise
        except Exception:
            raise ImageGenerationError(
                f"{endpoint.model}：请求可能已受理，未再次生成。请先核对供应商记录或异步任务。"
            ) from None
    raise ImageGenerationError(failure)
