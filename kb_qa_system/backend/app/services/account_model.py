"""Account access to the existing server-managed text provider."""
import asyncio
from contextlib import aclosing
from collections.abc import AsyncGenerator

from app.schemas.private_model import AccountCompletion
from app.services.private_model import PrivateModelError


def can_use_account_model(user) -> bool:
    return bool(user.is_active and (user.is_superuser or getattr(user, "user_type", "regular") == "regular"))


def select_account_client():
    from app.core.model_provider import get_model_manager
    return get_model_manager().get_text_client()


def model_messages(request):
    from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
    classes = {"user": HumanMessage, "assistant": AIMessage, "system": SystemMessage}
    return [classes[item.role](content=item.content) for item in request.messages]


async def account_model_status() -> dict:
    try:
        client = await asyncio.to_thread(select_account_client)
        return {"available": True, "model": client.config.model}
    except Exception:
        return {"available": False}


async def complete_account(request: AccountCompletion) -> dict:
    try:
        async with asyncio.timeout(120):
            client = await asyncio.to_thread(select_account_client)
            chunks = []
            size = 0
            # Use the existing provider's defaults without changing shared config.
            async with aclosing(client.astream(model_messages(request))) as stream:
                async for chunk in stream:
                    size += len(chunk.encode("utf-8"))
                    if size > 2 * 1024 * 1024:
                        raise PrivateModelError(502, "模型响应超过大小限制。")
                    chunks.append(chunk)
            content = "".join(chunks)
            if not content.strip():
                raise ValueError
            return {"content": content, "model": client.config.model}
    except PrivateModelError:
        raise
    except Exception:
        raise PrivateModelError(502, "账号云端模型暂不可用，请稍后重试。") from None


async def stream_account(request: AccountCompletion, completion=None) -> AsyncGenerator[str, None]:
    """Yield chunks from the existing account-managed provider."""
    try:
        async with asyncio.timeout(310):
            client = await asyncio.to_thread(select_account_client)
            metadata = completion if completion is not None else {}
            async with aclosing(client.astream_workbench([message.model_dump() for message in request.messages], metadata)) as stream:
                async for chunk in stream:
                    yield chunk
            if "finish_reason" not in metadata:
                raise PrivateModelError(502, "账号云端模型暂不可用，请稍后重试。")
    except PrivateModelError:
        raise
    except Exception:
        raise PrivateModelError(502, "账号云端模型暂不可用，请稍后重试。") from None


def account_vision_name():
    from app.core.model_provider.config_loader import ConfigLoader
    try:
        return next((endpoint.model for endpoint in ConfigLoader.load().providers.get('vision', [])
                     if endpoint.enabled and endpoint.api_key and endpoint.api_base and endpoint.model), None)
    except Exception:
        return None


async def complete_account_vision(request: AccountCompletion):
    """Explicit vision route: never silently send these images to the text endpoint."""
    if not any(isinstance(m.content, list) and any(p['type'] == 'image_url' for p in m.content) for m in request.messages):
        raise PrivateModelError(422, '请选择用于识别的图片。')

    def invoke():
        from app.core.model_provider import get_model_manager
        vision = get_model_manager().get_vision_client()
        result = vision.client.chat.completions.create(
            model=vision.config.model, messages=[m.model_dump() for m in request.messages],
            timeout=min(90, vision.config.timeout or 90),
        )
        content = result.choices[0].message.content
        if not content or len(content.encode('utf-8')) > 2 * 1024 * 1024:
            raise ValueError('Invalid response')
        reason = getattr(result.choices[0], 'finish_reason', None)
        return {'content': content, 'model': vision.config.model,
                'finish_reason': reason if reason in ('stop', 'length', 'content_filter', 'tool_calls') else 'unknown'}

    try:
        async with asyncio.timeout(95):
            return await asyncio.to_thread(invoke)
    except Exception:
        raise PrivateModelError(502, '账号视觉模型暂不可用，请检查模型配置或切换连接。') from None
