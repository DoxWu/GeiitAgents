"""Real HTTP/SQLite transactions and filesystem failure injection."""
import hashlib
import importlib.util
import sys
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_active_user, get_current_regular_user
from app.api.routes.agents import router as agents_router
from app.core.database import Base, get_db
from app.core.redis import RedisManager
from app.models import (
    AuditLog,
    Conversation,
    Document,
    DocumentChunk,
    EmailLog,
    FileCleanupJob,
    Note,
    QAEvent,
    Reminder,
    ReminderDelivery,
    SharedAgent,
    Todo,
    User,
)
from app.models.organization import Organization, OrganizationMembership
from app.services.document_lifecycle import activate_replacement
from app.services.file_cleanup import run_cleanup


def load_route(name, path):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parents[1] / 'app/api/routes' / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def fixture(monkeypatch, tmp_path):
    engine = create_engine('sqlite://', connect_args={'check_same_thread': False}, poolclass=StaticPool)
    event.listen(engine, 'connect', lambda connection, _: connection.execute('PRAGMA foreign_keys=ON'))
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as db:
        db.add_all([User(id=i, username=f'user{i}', email=f'user{i}@example.test', hashed_password='fixture',
                          is_active=True, user_type='regular') for i in [1, 2]])
        db.commit()
    auth = load_route('review_lifecycle_auth', 'auth.py')
    docs = load_route('review_lifecycle_docs', 'documents.py')
    monkeypatch.setattr(auth.settings, 'UPLOAD_DIR', str(tmp_path))
    monkeypatch.setattr(docs.document_processor, 'compute_file_hash',
                        lambda file_path: hashlib.sha256(Path(file_path).read_bytes()).hexdigest())
    monkeypatch.setattr(auth, 'verify_password', lambda *args: True)
    monkeypatch.setattr(auth, 'blacklist_token', lambda *args, **kwargs: True)
    monkeypatch.setattr(RedisManager, 'increment', lambda *args, **kwargs: 1)
    monkeypatch.setattr(RedisManager, 'acquire_lock', lambda *args, **kwargs: 'fixture-lock')
    monkeypatch.setattr(RedisManager, 'renew_lock', lambda *args, **kwargs: True)
    monkeypatch.setattr(RedisManager, 'release_lock', lambda *args: True)
    from app.tasks.document_tasks import process_document_task
    monkeypatch.setattr(process_document_task, 'delay', lambda *args: SimpleNamespace(id='fixture-task'))
    state = {'fail_commit': False}
    def database():
        with factory() as db:
            if state['fail_commit']:
                db.commit = Mock(side_effect=RuntimeError('synthetic DB failure'))
            yield db
    def user(db=Depends(get_db)):  # noqa: B008 - match the request's authentication session
        return db.get(User, state.get('user_id', 1))
    app = FastAPI()
    app.include_router(auth.router)
    app.include_router(docs.router)
    app.include_router(agents_router)
    app.dependency_overrides[get_db] = database
    app.dependency_overrides[get_current_active_user] = user
    app.dependency_overrides[get_current_regular_user] = user
    with TestClient(app, raise_server_exceptions=False) as client:
        yield SimpleNamespace(client=client, factory=factory, state=state, auth=auth, docs=docs, root=tmp_path)
    engine.dispose()


def seed_document(f, name='report.txt'):
    path = f.root / name
    path.write_bytes(b'synthetic report')
    with f.factory() as db:
        document = Document(user_id=1, title='Report', file_name=name, file_type='.txt', file_size=16,
            file_path=str(path), file_hash=hashlib.sha256(path.read_bytes()).hexdigest(), status='completed')
        db.add(document)
        db.flush()
        db.add(DocumentChunk(document_id=document.id, chunk_index=0, content='original indexed content'))
        db.commit()
        return document.id


@pytest.mark.parametrize('raced_status', ['pending', 'processing'])
def test_reprocess_rechecks_status_under_lock_before_dispatch(fixture, monkeypatch, raced_status):
    f = fixture
    doc_id = seed_document(f)
    from app.tasks.document_tasks import reprocess_document_task
    dispatch = Mock()
    monkeypatch.setattr(reprocess_document_task, 'delay', dispatch)
    def acquire(*_args, **_kwargs):
        with f.factory() as db:
            db.get(Document, doc_id).status = raced_status
            db.commit()
        return 'fixture-lock'
    monkeypatch.setattr(RedisManager, 'acquire_lock', acquire)
    response = f.client.post(f'/documents/{doc_id}/reprocess')
    assert response.status_code == 409, response.text
    assert response.json()['detail']['error']['code'] == 'DOCUMENT_ALREADY_PROCESSING'
    dispatch.assert_not_called()
    with f.factory() as db:
        assert db.get(Document, doc_id).status == raced_status
        assert db.query(DocumentChunk).count() == 1


@pytest.mark.parametrize('has_chunks,expected', [(True, 'completed'), (False, 'low_quality')])
def test_reprocess_fast_child_retains_its_task_id(fixture, monkeypatch, has_chunks, expected):
    from app.tasks import document_tasks

    doc_id = seed_document(fixture)
    with fixture.factory() as db:
        db.get(Document, doc_id).task_id = 'previous'
        db.get(Document, doc_id).quality_requested_at = datetime.now()
        db.commit()
    monkeypatch.setattr(document_tasks, 'SessionLocal', fixture.factory)
    monkeypatch.setitem(sys.modules, 'app.services.vector_store', SimpleNamespace(get_vector_store=Mock()))
    success = SimpleNamespace(processing_step='completed', processing_progress=100, quality_score=100,
                              chunks=[SimpleNamespace(token_count=1)] if has_chunks else [], to_chunk_dicts=lambda: [{}],
                              pages=[], tables=[], images=[], quality_issues=[],
                              total_duration_ms=1, cleaned_text='fixture')
    sys.modules['app.services.vector_store'].get_vector_store.return_value.add_chunks.return_value = 1
    pipeline = Mock()
    pipeline.compute_file_hash.return_value = None
    pipeline.process.return_value = success
    monkeypatch.setitem(sys.modules, 'app.services.document_pipeline.pipeline', SimpleNamespace(get_document_pipeline=lambda: pipeline))
    parent = document_tasks.reprocess_document_task
    child = document_tasks.process_document_task

    def dispatch(task, task_id):
        return lambda *args, **kwargs: task.apply(args=args, kwargs=kwargs, task_id=task_id, throw=True)

    monkeypatch.setattr(parent, 'delay', dispatch(parent, 'parent'))
    monkeypatch.setattr(child, 'delay', dispatch(child, 'child'))
    response = fixture.client.post(f'/documents/{doc_id}/reprocess')
    assert response.status_code == 200, response.text
    with fixture.factory() as db:
        row = db.get(Document, doc_id)
        assert (row.task_id, row.status) == ('child', expected)
        assert (row.quality_requested_at is None) == has_chunks
        if not has_chunks:
            assert '未提取到可检索的正文片段' in row.quality_issues
    status = fixture.client.get(f'/documents/{doc_id}/task-status').json()
    assert status['status'] == 'SUCCESS' and status['document_status'] == expected
    assert status['result']['status'] == expected
    assert child.apply(args=(doc_id,), task_id='child').result['status'] == 'superseded'
    pipeline.process.assert_called_once()


def quality_document(f, visibility='organization', role='member'):
    key = seed_document(f)
    with f.factory() as db:
        row = db.get(Document, key)
        row.status = 'low_quality'
        row.quality_issues = ['Poor text']
        row.content = 'extract sample'
        row.metadata_ = {'category': 'notes', 'tags': ['project'], 'ignored': 'internal'}
        row.visibility = visibility
        if visibility == 'organization':
            db.add(Organization(id=1, name='Alpha', slug='alpha', created_by=1))
            db.flush()
            row.organization_id = 1
            db.add_all([OrganizationMembership(organization_id=1, user_id=uid, role=member_role, status='active')
                        for uid, member_role in [(1, 'member'), (2, role)]])
        db.commit()
    f.state['user_id'] = 2
    return key


def replace(f, key, receipt=None, payload=b'corrected document', **scope):
    return f.client.post(f'/documents/{key}/replacement', files={'file': ('updated.txt', payload, 'text/plain')},
                         data={'upload_id': str(receipt or uuid.uuid4()),
                               **(scope or {'visibility': 'organization', 'organization_id': 1})})


@pytest.mark.parametrize('visibility', ['public', 'private', 'organization'])
def test_quality_request_and_extraction_respect_scope(fixture, visibility):
    f = fixture
    doc_id = quality_document(f, visibility)
    url = f'/documents/{doc_id}'
    inbox = '/documents?quality_requests=true'
    assert f.client.get(url + '/extracted').status_code == 404
    assert f.client.get(url + '/content').status_code == 404
    (f.root / 'report.txt').unlink()
    assert f.client.get(url + '/content').status_code == 404
    assert replace(f, doc_id).status_code == 404
    request = f.client.post(url + '/quality-request')
    if visibility == 'private':
        assert request.status_code == 404
        return
    assert request.status_code == 200, request.text
    received = request.json()['quality_requested_at']
    assert received and not request.json()['can_manage']
    assert f.client.post(url + '/quality-request').json()['quality_requested_at'] == received
    assert f.client.get(inbox).json()['total'] == 0
    if visibility == 'organization':
        with f.factory() as db:
            db.query(OrganizationMembership).filter_by(user_id=2).one().status = 'removed'
            db.commit()
        assert f.client.post(url + '/quality-request').status_code == 404
        assert f.client.get(url).status_code == 404
    f.state['user_id'] = 1
    assert f.client.post(url + '/quality-request').status_code == 409
    assert [row['id'] for row in f.client.get(inbox).json()['items']] == [doc_id]
    preview = f.client.get(url + '/extracted')
    assert preview.text == 'extract sample' and preview.headers['cache-control'] == 'no-store'
    assert f.client.get(url + '/content').text == 'extract sample'


@pytest.mark.parametrize('batch', [False, True])
def test_review_keeps_source_until_a_usable_candidate_succeeds(fixture, monkeypatch, batch):
    f = fixture
    key = quality_document(f)
    url = f'/documents/{key}'
    assert f.client.post(url + '/quality-request').is_success
    with f.factory() as db:
        db.query(OrganizationMembership).filter_by(user_id=2).one().role = 'org_admin'
        db.commit()
    assert f.client.get('/documents?quality_requests=true').json()['total'] == 1
    assert replace(f, key, visibility='private').status_code == 409
    assert replace(f, key, payload=b'synthetic report').status_code == 409
    receipt = uuid.uuid4()
    response = replace(f, key, receipt)
    assert response.status_code == 201, response.text
    candidate = response.json()
    assert candidate['is_replacement'] and candidate['supersedes_document_id'] == key
    assert candidate['title'] == 'Report' and candidate['organization_id'] == 1
    assert candidate['metadata_'] == {'category': 'notes', 'tags': ['project']}
    child = candidate['id']
    assert replace(f, key, receipt).json()['id'] == child
    assert f.client.get(f'/documents/uploads/{receipt}').json()['id'] == child
    assert replace(f, key, receipt, b'changed again').status_code == 409
    assert replace(f, key).status_code == 409
    assert f.client.get(url).json()['replacement_id'] == child
    assert f.client.post(url + '/reprocess').status_code == 409
    assert f.client.delete(url).status_code == 409
    assert f.client.patch(url + '/move?visibility=private').status_code == 409
    assert f.client.patch(f'/documents/{child}/move?visibility=private').status_code == 409
    assert f.client.post('/documents/batch-delete', json={'document_ids': [key]}).json()['success_count'] == 0
    moved = f.client.post('/documents/batch-move', json={'document_ids': [key, child], 'visibility': 'private'})
    assert moved.json()['success_count'] == 0
    with f.factory() as db:
        assert db.query(Document).count() == 2
        row = db.get(Document, child)
        assert row.user_id == 1
        row.status = 'low_quality' if batch else 'failed'
        if batch:
            activate_replacement(db, row)
        db.commit()
        assert not db.get(Document, key).is_deleted and db.get(Document, key).quality_requested_at
        assert db.query(DocumentChunk).filter_by(document_id=key).count() == 1
        assert not f.docs.permission_service.get_accessible_document_ids(db, 2)
    assert replace(f, child).status_code == 409
    monkeypatch.setitem(sys.modules, 'app.services.vector_store', SimpleNamespace(get_vector_store=Mock()))
    if batch:
        assert f.client.post('/documents/batch-delete', json={'document_ids': [child]}).json()['success_count'] == 1
    else:
        assert f.client.delete(f'/documents/{child}?replacement_only=true').status_code == 204
    assert f.client.get(url).json()['replacement_id'] is None
    final_receipt = uuid.uuid4()
    final_id = replace(f, key, final_receipt).json()['id']
    with f.factory() as db:
        final = db.get(Document, final_id)
        final.status, final.chunk_count = 'completed', 1
        db.add(DocumentChunk(document_id=final_id, chunk_index=0, content='corrected text'))
        activate_replacement(db, final)
        db.commit()
        assert db.get(Document, key).is_deleted and db.get(Document, key).quality_requested_at is None
        assert db.query(DocumentChunk).one().document_id == final_id
        assert f.docs.permission_service.get_accessible_document_ids(db, 2) == [final_id]
    assert replace(f, key, final_receipt).json()['id'] == final_id
    assert f.client.delete(f'/documents/{final_id}?replacement_only=true').status_code == 409
    assert f.client.get(f'/documents/{final_id}').json()['status'] == 'completed'
    assert f.client.get('/documents?quality_requests=true').json()['total'] == 0


def test_duplicate_in_former_organization_is_not_a_personal_conflict(fixture):
    f = fixture
    quality_document(f)
    with f.factory() as db:
        db.query(OrganizationMembership).filter_by(user_id=1).one().status = 'removed'
        db.commit()
    f.state['user_id'] = 1
    uploaded = f.client.post('/documents/upload', files={'file': ('own.txt', b'synthetic report', 'text/plain')})
    assert uploaded.status_code == 201 and uploaded.json()['visibility'] == 'private'


def test_account_commit_failure_keeps_files_and_qa(fixture):
    f = fixture
    doc_id = seed_document(f)
    f.state['fail_commit'] = True
    response = f.client.request('DELETE', '/auth/account', json={'password': 'fixture'})
    assert response.status_code == 500
    assert (f.root / 'report.txt').exists()
    with f.factory() as db:
        assert db.get(User, 1)
        assert db.get(Document, doc_id)
        assert db.query(FileCleanupJob).count() == 0


def test_account_delete_erases_payloads_and_queues_files(fixture, monkeypatch):
    f = fixture
    doc_id = seed_document(f)
    image_dir = f.root / f'images_{doc_id}'
    image_dir.mkdir()
    (image_dir / 'image.png').write_bytes(b'fixture')
    with f.factory() as db:
        db.add(SharedAgent(id='agent-delete-fixture', owner_id=1, name='Private definition', summary='', definition='{}'))
        db.add(QAEvent(user_id=1, question='personal secret', answer='private', status='success'))
        db.add(QAEvent(user_id=2, question='', status='success'))
        db.add(AuditLog(user_id=1, action='old', resource_type='user', resource_id=1,
                        detail={'email': 'private'}, ip_address='1.1.1.1'))
        db.add(Note(user_id=1, title='private', content='private'))
        db.add(EmailLog(recipient='user1@example.test', subject='private', html_body='private', email_type='test'))
        db.commit()
    denied = f.client.request('DELETE', '/auth/account', json={'password': 'fixture'})
    assert denied.status_code == 409 and denied.json()['detail']['error']['code'] == 'HANDOVER_REQUIRED'
    preview = f.client.get('/auth/account/impact').json()
    assert preview['public_count'] == 1
    response = f.client.request('DELETE', '/auth/account', json={
        'password': 'fixture', 'handover_confirmation': preview['confirmation'],
    })
    assert response.status_code == 200, response.text
    assert response.json()['file_cleanup_status'] == 'pending'
    assert (f.root / 'report.txt').exists()
    with f.factory() as db:
        assert db.get(User, 1) is None
        assert db.get(SharedAgent, 'agent-delete-fixture') is None
        assert db.query(Note).count() == 0
        assert db.query(QAEvent).count() == 1
        assert all(log.detail is None or log.detail == {'result': 'deleted'} for log in db.query(AuditLog))
        assert db.query(EmailLog).first().html_body == ''
        assert run_cleanup(db)['completed'] == 1
        assert run_cleanup(db)['examined'] == 0
    assert not (f.root / 'report.txt').exists()
    assert not image_dir.exists()


def test_cleanup_failure_is_durable_and_retryable(fixture, monkeypatch):
    f = fixture
    seed_document(f)
    assert f.client.request('DELETE', '/auth/account', json={'password': 'fixture'}).status_code == 200
    from app.services import file_cleanup
    remove = file_cleanup.os.remove
    monkeypatch.setattr(file_cleanup.os, 'remove', Mock(side_effect=PermissionError('fixture')))
    now = datetime.now()
    with f.factory() as db:
        assert run_cleanup(db, now=now)['completed'] == 0
        job = db.query(FileCleanupJob).one()
        assert job.status == 'retry' and job.attempts == 1
    monkeypatch.setattr(file_cleanup.os, 'remove', remove)
    with f.factory() as db:
        assert run_cleanup(db, now=now + timedelta(hours=1))['completed'] == 1


def test_cleanup_does_not_remove_shared_legacy_image_directory(fixture):
    f = fixture
    seed_document(f, 'report.txt')
    shared = f.root / 'images_report'
    shared.mkdir()
    (shared / 'shared.png').write_bytes(b'belongs to both records')
    other_file = f.root / 'other-report.docx'
    other_file.write_bytes(b'other account document')
    with f.factory() as db:
        db.add(Document(user_id=2, title='Other', file_name='report.docx', file_type='.docx',
            file_size=23, file_path=str(other_file), status='completed'))
        db.commit()
    assert f.client.request('DELETE', '/auth/account', json={'password': 'fixture'}).status_code == 200
    with f.factory() as db:
        result = run_cleanup(db)
        job = db.query(FileCleanupJob).one()
        assert result['completed'] == 0
        assert job.status == 'needs_review'
        assert job.paths == []
        assert job.manual_review
    assert shared.exists()
    assert (shared / 'shared.png').exists()
    assert other_file.exists()
    assert not (f.root / 'report.txt').exists()


@pytest.mark.parametrize('failure', ['folder', 'commit', 'publish'])
def test_overwrite_failures_preserve_old_document_and_vectors(fixture, monkeypatch, failure):
    f = fixture
    doc_id = seed_document(f)
    data = {'conflict_resolution': 'overwrite'}
    if failure == 'folder':
        data['folder_id'] = '999'
    if failure == 'commit':
        f.state['fail_commit'] = True
    if failure == 'publish':
        from app.tasks.document_tasks import process_document_task
        monkeypatch.setattr(process_document_task, 'delay', Mock(side_effect=RuntimeError('broker failure')))
    response = f.client.post('/documents/upload', data=data, files={'file': ('report.txt', b'synthetic report', 'text/plain')})
    assert response.status_code == (400 if failure == 'folder' else 500 if failure == 'commit' else 201), response.text
    with f.factory() as db:
        old = db.get(Document, doc_id)
        assert not old.is_deleted and old.status == 'completed'
        assert db.query(DocumentChunk).filter_by(document_id=doc_id).count() == 1
        assert db.query(Document).count() == (2 if failure == 'publish' else 1)
    assert len(list(f.root.iterdir())) == (2 if failure == 'publish' else 1)


def test_replacement_switch_is_one_transaction(fixture):
    f = fixture
    doc_id = seed_document(f)
    response = f.client.post('/documents/upload', data={'conflict_resolution': 'overwrite'},
        files={'file': ('report.txt', b'synthetic report', 'text/plain')})
    assert response.status_code == 201, response.text
    new_id = response.json()['id']
    with f.factory() as db:
        new = db.get(Document, new_id)
        assert new.supersedes_document_id == doc_id
        assert not db.get(Document, doc_id).is_deleted
        new.status, new.chunk_count = 'completed', 1
        activate_replacement(db, new)
        db.rollback()  # final commit failure leaves the old version fully intact
        assert not db.get(Document, doc_id).is_deleted
        assert db.query(DocumentChunk).filter_by(document_id=doc_id).count() == 1
        new = db.get(Document, new_id)
        new.status, new.chunk_count = 'completed', 1
        activate_replacement(db, new)
        db.commit()
        assert db.get(Document, doc_id).is_deleted
        assert db.query(DocumentChunk).filter_by(document_id=doc_id).count() == 0
        activate_replacement(db, new)  # idempotent after the switch


def test_account_export_includes_personal_and_archived_modules(fixture):
    f = fixture
    seed_document(f)
    with f.factory() as db:
        db.add(Note(user_id=1, title='note', content='content'))
        db.add(SharedAgent(id='agent-export-fixture', owner_id=1, name='Reviewer', summary='fixture',
                           definition='{"name":"Reviewer","summary":"fixture","instructions":"review","inputFields":[{"key":"context","label":"Context","type":"string","required":true,"description":""}],"outputFields":[{"key":"result","label":"Result","type":"string","required":true,"description":""}]}'))
        db.add(Note(user_id=2, title='other-private', content='must not export'))
        db.add(Todo(user_id=1, title='todo', status='archived'))
        db.add(Conversation(user_id=1, title='inactive', is_active=False))
        reminder = Reminder(user_id=1, recipient='user1@example.test', request_id='fixture', request_hash='x'*64,
                            subject='reminder', body='body', anchor_at=datetime.now(), archived_at=datetime.now())
        db.add(reminder)
        db.flush()
        email = EmailLog(recipient='user1@example.test', subject='r', html_body='r', email_type='reminder')
        db.add(email)
        db.flush()
        db.add(ReminderDelivery(reminder_id=reminder.id, email_log_id=email.id, revision=1,
                               scheduled_at=datetime.now(), next_attempt_at=datetime.now()))
        db.commit()
    response = f.client.get('/auth/export-data')
    assert response.status_code == 200, response.text
    payload = response.json()
    assert len(payload['notes']) == len(payload['todos']) == len(payload['reminders']) == len(payload['reminder_deliveries']) == 1
    assert payload['conversations'][0]['is_active'] is False
    assert 'other-private' not in response.text
    assert 'client_local_knowledge' in payload['coverage']['excluded']
    assert payload['shared_agents'][0]['id'] == 'agent-export-fixture'
    assert 'owned_shared_agents' in payload['coverage']['included']
    assert response.headers['cache-control'] == 'no-store'


def test_shared_agent_library_enforces_owner_permissions_and_strict_contract(fixture):
    f = fixture
    payload = {'agent': {'name': 'Reviewer', 'summary': 'Review reports', 'instructions': 'Review safely.',
        'inputFields': [{'key': 'context', 'label': 'Context', 'type': 'string', 'required': True, 'description': ''}],
        'outputFields': [{'key': 'result', 'label': 'Result', 'type': 'string', 'required': True, 'description': ''}]}}
    response = f.client.post('/agents/public', json=payload)
    assert response.status_code == 201, response.text
    agent_id = response.json()['id']
    assert response.headers['cache-control'] == 'no-store'
    assert f.client.get('/agents/mine').json()[0]['id'] == agent_id
    assert f.client.put('/agents/public/' + agent_id, json=payload).status_code == 200
    assert f.client.post('/agents/public', json={**payload, 'credential': 'unexpected'}).status_code == 422
    with f.factory() as db:
        db.add(SharedAgent(id='other-owner-agent', owner_id=2, name='Other', summary='', definition='{}'))
        db.commit()
    assert f.client.put('/agents/public/other-owner-agent', json=payload).status_code == 404
    assert f.client.delete('/agents/public/other-owner-agent').status_code == 404


def test_document_filters_use_literal_name_search_and_inclusive_dates(fixture):
    f = fixture
    records = [
        dict(user_id=1, title="May summary", file_name="summary.pdf", file_type=".pdf",
             status="completed", created_at=datetime(2026, 5, 1, 23, 59), content="private body marker"),
        dict(user_id=1, title="Budget 100%", file_name="budget_100%.pdf", file_type=".pdf",
             status="failed", created_at=datetime(2026, 5, 2, 0, 0), content="other text"),
        dict(user_id=1, title="Later summary", file_name="summary.txt", file_type=".txt",
             status="completed", created_at=datetime(2026, 5, 2, 23, 59, 59), content="other text"),
        dict(user_id=2, title="Private report", file_name="private.pdf", file_type=".pdf",
             status="completed", created_at=datetime(2026, 5, 2, 12, 0), content="other text"),
    ]
    with f.factory() as db:
        db.add_all([
            Document(file_path=f"/synthetic/{i}.txt", file_size=1, visibility="private", **record)
            for i, record in enumerate(records)
        ])
        db.commit()

    response = f.client.get("/documents", params={
        "date_from": "2026-05-02", "date_to": "2026-05-02", "file_type": ".PDF", "status": "failed",
    })
    assert response.status_code == 200, response.text
    assert [item["title"] for item in response.json()["items"]] == ["Budget 100%"]

    literal_percent = f.client.get("/documents", params={"search": "%"})
    assert literal_percent.status_code == 200
    assert [item["title"] for item in literal_percent.json()["items"]] == ["Budget 100%"]
    content_only = f.client.get("/documents", params={"search": "private body marker"})
    assert content_only.status_code == 200 and content_only.json()["items"] == []
    reversed_dates = f.client.get("/documents", params={"date_from": "2026-05-03", "date_to": "2026-05-02"})
    assert reversed_dates.status_code == 422


def test_document_cursor_keeps_current_stable_sort_order(fixture):
    f = fixture
    with f.factory() as db:
        db.add_all([
            Document(user_id=1, title=f"Tie {i}", file_name=f"tie-{i}.pdf", file_type=".pdf",
                     file_size=1, file_path=f"/synthetic/tie-{i}.pdf", status="completed",
                     visibility="private", created_at=datetime(2026, 6, 1, 12, 0))
            for i in range(3)
        ])
        db.commit()
    first = f.client.get("/documents", params={"page_size": 1, "sort_by": "created_at", "sort_order": "asc"})
    assert first.status_code == 200
    first_item = first.json()["items"][0]
    second = f.client.get("/documents", params={"page_size": 1, "sort_by": "created_at", "sort_order": "asc", "cursor": first_item["id"]})
    assert second.status_code == 200
    second_item = second.json()["items"][0]
    third = f.client.get("/documents", params={"page_size": 1, "sort_by": "created_at", "sort_order": "asc", "cursor": second_item["id"]})
    assert third.status_code == 200
    ids = [first_item["id"], second_item["id"], third.json()["items"][0]["id"]]
    assert len(set(ids)) == 3


def test_cursor_uses_stored_database_timestamps_and_not_rounded_python_values(fixture):
    with fixture.factory() as db:
        for i in range(3):
            db.add(Document(user_id=1, title=f"Report {i}", file_name=f"r{i}.txt", file_type=".txt",
                            file_size=1, file_path=f"/synthetic/{i}", status="completed", visibility="private"))
        db.commit()
    params = {"page_size": 1, "sort_by": "updated_at", "sort_order": "desc"}
    ids = []
    for _ in range(3):
        response = fixture.client.get("/documents", params=params).json()
        ids.append(response["items"][0]["id"])
        params["cursor"] = response["next_cursor"]
    assert len(set(ids)) == 3, ids


def test_organization_scope_keeps_search_cursor_overview_and_revocation_consistent(fixture):
    f = fixture
    with f.factory() as db:
        for oid in (1, 2):
            db.add(Organization(id=oid, name=f"Group {oid}", slug=f"group-{oid}", created_by=1))
            db.flush()
            db.add(OrganizationMembership(organization_id=oid, user_id=1, status="active", role="member"))
            for index in range(101):
                db.add(Document(user_id=1 if not index else 2, title="共同文件", file_name="shared.txt",
                                file_type=".txt", file_size=1, file_path=f"/test/{oid}/{index}",
                                status="completed", chunk_count=oid, visibility="organization", organization_id=oid,
                                updated_at=datetime(2026, 6, 1)))
        db.add(Document(user_id=1, title="共同文件", file_name="shared.txt", file_type=".txt", file_size=1,
                        file_path="/test/personal", status="completed", visibility="private", chunk_count=4))
        db.commit()

    def listing(scope, **params):
        return f.client.get("/documents", params={"scope": scope, "search": "共同文件", "status": "completed",
                                                  "sort_by": "updated_at", "page_size": 20, **params})

    def stats(scope):
        return f.client.get("/documents/stats/overview", params={"scope": scope})

    assert listing("accessible").json()["total"] == 203
    assert listing("mine").json()["total"] == 3
    assert listing("private").json()["total"] == 1
    assert stats("private").json()["total_chunks"] == 4
    assert listing("organization:0").status_code == 422
    assert listing("organization:99").status_code == 403
    assert stats("organization:99").status_code == 403
    by_org = []
    for oid in (1, 2):
        scope = f"organization:{oid}"
        pages = [listing(scope, page=n).json() for n in range(1, 7)]
        rows = [row for page in pages for row in page["items"]]
        assert len(rows) == len({r["id"] for r in rows}) == 101
        assert all(row["organization_id"] == oid for row in rows)
        assert stats(scope).json()["total_chunks"] == 101 * oid
        assert listing(scope, cursor=pages[4]["next_cursor"]).json()["items"] == pages[5]["items"]
        by_org.append(rows[0]["id"])
    assert listing("organization:1", cursor=by_org[1]).status_code == 422
    with f.factory() as db:
        db.query(OrganizationMembership).filter_by(organization_id=1).one().status = "removed"
        db.get(Organization, 2).is_active = False
        db.commit()
    for scope in ("organization:1", "organization:2"):
        assert listing(scope).status_code == stats(scope).status_code == 403
    assert listing("mine").json()["total"] == listing("accessible").json()["total"] == 1


def test_url_import_honors_folder_and_live_organization_membership(fixture, monkeypatch):
    from app.models.document_folder import DocumentFolder
    f = fixture
    with f.factory() as db:
        db.add(Organization(id=1, name="Group", slug="group", created_by=1))
        db.add_all([DocumentFolder(id=i, user_id=i, name=f"branch{i}") for i in (1, 2)])
        db.flush()
        db.add(OrganizationMembership(organization_id=1, user_id=1, status="active", role="member"))
        db.commit()
    monkeypatch.setattr(f.docs, "validate_url", lambda url, **_: url)
    fetch = Mock(return_value="fixture text")
    monkeypatch.setattr(f.docs.document_processor, "extract_from_url", fetch)
    body = {"url": "https://example.test/a", "visibility": "organization", "organization_id": 1}
    assert f.client.post("/documents/import-url", data={**body, "folder_id": 2}).status_code == 403
    fetch.assert_not_called()
    result = f.client.post("/documents/import-url", data={**body, "folder_id": 1})
    assert result.status_code in (200, 201), result.text
    assert result.json()["folder_id"] == result.json()["organization_id"] == 1

    def leave(_url):
        with f.factory() as db:
            db.query(OrganizationMembership).one().status = "removed"
            db.commit()
        return "late page"

    fetch.side_effect = leave
    denied = f.client.post("/documents/import-url", data={**body, "url": "https://example.test/b"})
    assert denied.status_code == 403
    with f.factory() as db:
        assert db.query(Document).count() == 1
    assert len(list(f.root.glob("*_url_import.txt"))) == 1


def test_document_stats_accessible_matches_list_privacy_scope(fixture):
    f = fixture
    with f.factory() as db:
        db.add_all([
            Document(user_id=1, title="Own", file_name="own.pdf", file_type=".pdf", file_size=1,
                     file_path="/synthetic/own.pdf", status="completed", visibility="private", chunk_count=2),
            Document(user_id=2, title="Other private", file_name="private.pdf", file_type=".pdf", file_size=1,
                     file_path="/synthetic/private.pdf", status="completed", visibility="private", chunk_count=100),
            Document(user_id=2, title="Public", file_name="public.pdf", file_type=".pdf", file_size=1,
                     file_path="/synthetic/public.pdf", status="completed", visibility="public", chunk_count=3),
        ])
        db.commit()
        user = db.get(User, 1)
        user.is_superuser = True
        db.commit()

    response = f.client.get("/documents/stats/overview")
    assert response.status_code == 200, response.text
    assert response.json()["total_documents"] == 2
    assert response.json()["total_chunks"] == 5
