"""Exercise the actual router with isolated auth/rate-limit dependencies."""
import base64
import importlib.util
import sys
import types
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient


def test_authenticated_route_validation_no_cache_and_key_header(monkeypatch):
    from test_concurrency_controls import FakeAsyncRedis

    from app.services import request_concurrency
    monkeypatch.setattr(request_concurrency, 'async_redis_client', FakeAsyncRedis())
    monkeypatch.setattr(request_concurrency.settings, 'REQUEST_QUEUE_WAIT_SECONDS', 0)
    def auth():
        raise HTTPException(401, "Authentication required")
    def rate_limit(*args, **kwargs):
        return lambda: None
    deps = types.ModuleType("app.api.deps")
    deps.get_current_active_user = auth
    limits = types.ModuleType("app.core.rate_limit")
    limits.rate_limit = rate_limit
    path = Path(__file__).parents[1] / "app/api/routes/private_models.py"
    spec = importlib.util.spec_from_file_location("isolated_private_route", path)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {"app.api.deps": deps, "app.core.rate_limit": limits}):
        spec.loader.exec_module(module)
    app = FastAPI()
    app.include_router(module.router, prefix="/api/v1")
    client = TestClient(app)
    url = "/api/v1/private-models/complete"
    body = {"base_url": "https://models.example/v1", "model": "test", "messages": [{"role": "user", "content": "hello"}]}
    assert client.post(url, json=body).status_code == 401
    list_url = "/api/v1/private-models/models"
    assert client.post(list_url, json={"base_url": body["base_url"]}).status_code == 401
    tools_url = "/api/v1/private-models/tools/complete"
    account_tools_url = "/api/v1/private-models/account/tools/complete"
    assert client.post(tools_url, json=body).status_code == 401
    assert client.post(account_tools_url, json={"messages": body["messages"]}).status_code == 401
    app.dependency_overrides[auth] = lambda: types.SimpleNamespace(id=7)
    tool_completion = AsyncMock(return_value={"content": "done", "tool_calls": []})
    with patch.object(module, "complete_private_tools", tool_completion), patch.object(module, "complete_account_tools", tool_completion):
        response = client.post(tools_url, json=body, headers={"X-Model-Api-Key": "fixture-private-key"})
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert tool_completion.await_args.args[1] == "fixture-private-key"
        invalid = client.post(tools_url, json={**body, "api_key": "fixture-private-key"})
        assert invalid.status_code == 422 and "fixture-private-key" not in invalid.text
        assert invalid.headers["cache-control"] == "no-store"
        oversized = client.post(tools_url, content=b"x" * (1024 * 1024 + 1))
        assert oversized.status_code == 413 and oversized.headers["cache-control"] == "no-store"
        app.dependency_overrides[auth] = lambda: types.SimpleNamespace(id=7, is_active=True, is_superuser=False, user_type="guest")
        denied = client.post(account_tools_url, json={"messages": body["messages"]})
        assert denied.status_code == 403 and denied.headers["cache-control"] == "no-store"
        assert tool_completion.await_count == 1
        app.dependency_overrides[auth] = lambda: types.SimpleNamespace(id=7, is_active=True, is_superuser=False, user_type="regular")
        response = client.post(account_tools_url, json={"messages": body["messages"]})
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert len(tool_completion.await_args.args) == 1
        assert client.post(account_tools_url, json=body).status_code == 422
        assert tool_completion.await_count == 2
    catalog = AsyncMock(return_value={"models": [{"id": "only-id"}], "truncated": False})
    with patch.object(module, "list_private_models", catalog):
        response = client.post(list_url, json={"base_url": body["base_url"]}, headers={"X-Model-Api-Key": "fixture-private-key"})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert catalog.await_args.args[1] == "fixture-private-key"
        assert catalog.await_args.args[0].model_dump() == {"base_url": body["base_url"]}
        invalid = client.post(list_url, json={"base_url": body["base_url"], "api_key": "fixture-private-key"})
        assert invalid.status_code == 422
        assert "fixture-private-key" not in invalid.text
        assert invalid.headers["cache-control"] == "no-store"
        assert catalog.await_count == 1
    completion = AsyncMock(return_value={"content": "done", "model": "test"})
    with patch.object(module, "complete_private", completion):
        response = client.post(url, json=body, headers={"X-Model-Api-Key": "fixture-private-key"})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == {"content": "done", "model": "test"}
        assert completion.await_args.args[1] == "fixture-private-key"
        image_content = [{"type": "text", "text": "Check this chart"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}]
        image_body = {"base_url": body["base_url"], "model": body["model"], "messages": [{"role": "user", "content": image_content}]}
        assert client.post(url, json=image_body, headers={"X-Model-Api-Key": "fixture-private-key"}).status_code == 200
        assert completion.await_args.args[0].messages[0].content == image_content
        invalid = client.post(url, json={**body, "api_key": "fixture-private-key"})
        assert invalid.status_code == 422
        assert "fixture-private-key" not in invalid.text
        oversized = client.post(url, content=b"x" * (6 * 1024 * 1024 + 1))
        assert oversized.status_code == 413
        assert completion.await_count == 2

    async def private_chunks(data, api_key, completion):
        assert api_key == "fixture-private-key"
        yield "one"
        yield "two"
        completion["finish_reason"] = "length"

    with patch.object(module, "stream_private", private_chunks):
        response = client.post("/api/v1/private-models/complete/stream", json=body, headers={"X-Model-Api-Key": "fixture-private-key"})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert '"type": "chunk"' in response.text
        assert '"content": "onetwo"' in response.text
        assert '"finish_reason": "length"' in response.text

    status = AsyncMock(return_value={"available": True, "model": "server-model"})
    account_completion = AsyncMock(return_value={"content": "cloud reply", "model": "server-model"})
    with patch.object(module, "account_model_status", status), patch.object(module, "complete_account", account_completion):
        account_url = "/api/v1/private-models/account"
        app.dependency_overrides.clear()
        assert client.get(account_url).status_code == 401
        assert client.post(account_url + "/complete", json={"messages": body["messages"]}).status_code == 401
        app.dependency_overrides[auth] = lambda: types.SimpleNamespace(id=7, is_active=True, is_superuser=False, user_type="guest")
        assert client.get(account_url).json() == {"available": False}
        assert client.post(account_url + "/complete", json={"messages": body["messages"]}).status_code == 403
        status.assert_not_called()
        account_completion.assert_not_called()
        app.dependency_overrides[auth] = lambda: types.SimpleNamespace(id=7, is_active=True, is_superuser=False, user_type="regular")
        with patch.object(module, 'account_vision_name', return_value=None):
            assert client.get(account_url).json() == {"available": True, "model": "server-model"}
        with patch.object(module, 'account_vision_name', return_value='fixture-vision'):
            assert client.get(account_url).json()['vision_model'] == 'fixture-vision'
            status.return_value = {"available": False}
            assert client.get(account_url).json() == {"available": False, "vision_model": "fixture-vision"}
        response = client.post(account_url + "/complete", json={"messages": body["messages"]})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["content"] == "cloud reply"
        image_content = [{"type": "text", "text": "Check this chart"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}]
        response = client.post(account_url + "/complete", json={"messages": [{"role": "user", "content": image_content}]})
        assert response.status_code == 200
        assert account_completion.await_args.args[0].messages[0].content == image_content
        vision = AsyncMock(return_value={'content': 'draft', 'model': 'vision'})
        with patch.object(module, 'complete_account_vision', vision):
            result = client.post(account_url + '/vision', json={'messages': [{'role': 'user', 'content': image_content}]})
            assert result.json()['model'] == 'vision'
            assert vision.await_args.args[0].messages[0].content == image_content
        assert client.post(account_url + "/complete", json=body).status_code == 422
        assert account_completion.await_count == 2

    # Two reference images exceed the former 64 KiB cap but remain bounded.
    reference = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'x' * 60_000).decode()
    image_body = {'prompt': 'edit subject', 'reference_images': [reference, reference]}
    image_mock = AsyncMock(return_value={'data_url': 'data:image/png;base64,iVBORw0KGgo='})
    with patch.object(module, 'generate_private_image', image_mock), patch.object(module, 'generate_server_image', image_mock):
        private_url = '/api/v1/private-models/images/generate'
        server_url = '/api/v1/private-models/server-images/generate'
        response = client.post(private_url, json={**image_body, 'base_url': body['base_url'], 'model': 'edit'}, headers={'X-Model-Api-Key': 'synthetic'})
        assert response.status_code == 200 and response.headers['cache-control'] == 'no-store'
        assert image_mock.await_args.args[0].reference_images == [reference, reference]
        response = client.post(server_url, json={**image_body, 'endpoint_id': 'primary', 'consent': True})
        assert response.status_code == 200 and image_mock.await_args.args[3] == [reference, reference]
        assert client.post(server_url, json={**image_body, 'endpoint_id': 'primary', 'consent': False}).status_code == 400
        invalid = client.post(server_url, json={**image_body, 'endpoint_id': 'primary', 'consent': True, 'reference_images': ['synthetic-secret-not-an-image']})
        assert invalid.status_code == 422 and 'synthetic-secret-not-an-image' not in invalid.text
        assert image_mock.await_count == 2
        for image_url in [private_url, server_url]:
            assert client.post(image_url, content=b'x' * (5 * 1024 * 1024 + 1)).status_code == 413

    async def account_chunks(data, completion):
        yield "账号"
        yield "回答"
        completion["finish_reason"] = "stop"

    with patch.object(module, "stream_account", account_chunks):
        response = client.post(account_url + "/complete/stream", json={"messages": body["messages"]})
        assert response.status_code == 200
        assert '"content": "账号"' in response.text
        assert '"content": "回答"' in response.text
