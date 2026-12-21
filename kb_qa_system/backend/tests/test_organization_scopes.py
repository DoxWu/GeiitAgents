import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.routes import agents, organizations
from app.api.routes.document_chat import _check_session_source
from app.core.database import Base
from app.models.capability import SharedCapability
from app.models.conversation import Conversation
from app.models.document import Document
from app.models.organization import Organization, OrganizationMembership, OrganizationWorkflow
from app.models.shared_agent import SharedAgent
from app.models.user import User
from app.schemas.agent import AgentSpec, SharedAgentCreate
from app.schemas.organization import OrganizationMemberDecision
from app.services.account_handover import account_impact
from app.services.permission import permission_service


@pytest.fixture
def db():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine, tables=[
        User.__table__, Organization.__table__, OrganizationMembership.__table__, Conversation.__table__,
        SharedAgent.__table__, OrganizationWorkflow.__table__, Document.__table__, SharedCapability.__table__,
    ])
    with Session(engine, expire_on_commit=False) as session:
        yield session
    engine.dispose()


def seed_users(db):
    users = [
        User(id=1, username="owner", email="owner@example.test", hashed_password="hash"),
        User(id=2, username="admin", email="admin@example.test", hashed_password="hash"),
        User(id=3, username="member", email="member@example.test", hashed_password="hash"),
        User(id=4, username="outsider", email="outsider@example.test", hashed_password="hash"),
    ]
    db.add_all(users)
    db.commit()
    return users


def agent_spec(name="Shared helper"):
    return AgentSpec(
        name=name,
        summary="",
        instructions="Follow the task contract.",
        inputFields=[{"key": "context", "label": "Context", "type": "string", "required": True}],
        outputFields=[{"key": "result", "label": "Result", "type": "string", "required": True}],
    )


def test_shared_agents_are_filtered_by_active_membership_and_revoked_on_leave(db):
    owner, admin, member, outsider = seed_users(db)
    org_a = Organization(id=1, name="Alpha", slug="alpha", created_by=admin.id)
    org_b = Organization(id=2, name="Beta", slug="beta", created_by=admin.id)
    db.add_all([org_a, org_b])
    db.flush()
    db.add_all([
        OrganizationMembership(organization_id=1, user_id=owner.id, role="member", status="removed"),
        OrganizationMembership(organization_id=1, user_id=member.id, role="member", status="active"),
        OrganizationMembership(organization_id=1, user_id=admin.id, role="org_admin", status="active"),
        OrganizationMembership(organization_id=2, user_id=outsider.id, role="member", status="active"),
    ])
    scoped = SharedAgent(
        id="10000000-0000-4000-8000-000000000001", owner_id=owner.id, organization_id=1,
        name="Alpha helper", summary="", definition=agent_spec("Alpha helper").model_dump_json(by_alias=True),
    )
    global_agent = SharedAgent(
        id="10000000-0000-4000-8000-000000000002", owner_id=owner.id, organization_id=None,
        name="Global helper", summary="", definition=agent_spec("Global helper").model_dump_json(by_alias=True),
    )
    other_org = SharedAgent(
        id="10000000-0000-4000-8000-000000000003", owner_id=outsider.id, organization_id=2,
        name="Beta helper", summary="", definition=agent_spec("Beta helper").model_dump_json(by_alias=True),
    )
    db.add_all([scoped, global_agent, other_org])
    db.commit()

    visible = agents.list_public_agents(limit=100, db=db, _user=member)
    assert {item["id"] for item in visible} == {scoped.id, global_agent.id}
    assert agents.list_public_agents(db=db, _user=member, organization_id=2, q="Beta") == []
    assert [r["id"] for r in agents.list_public_agents(db=db, _user=member, organization_id=0)] == [global_agent.id]
    assert agents.list_public_agents(db=db, _user=member, q="%") == []
    assert agents.list_public_agents(db=db, _user=member, q="helper", limit=1, offset=1) == visible[1:]
    own = agents.list_my_agents(db=db, user=owner)
    assert [item["id"] for item in own] == [global_agent.id]

    with pytest.raises(HTTPException) as denied:
        agents.update_agent(
            scoped.id,
            SharedAgentCreate(agent=agent_spec("Leaked"), organizationId=None),
            db=db,
            user=owner,
        )
    assert denied.value.status_code == 404
    assert db.query(SharedAgent).filter(SharedAgent.id == scoped.id).one().organization_id == 1

    db.delete(db.query(OrganizationMembership).filter_by(organization_id=1, user_id=member.id).one())
    db.commit()
    assert {item["id"] for item in agents.list_public_agents(limit=100, db=db, _user=member)} == {global_agent.id}


def test_membership_leave_requires_org_admin_review_and_last_admin_is_protected(db):
    owner, admin, member, outsider = seed_users(db)
    org = Organization(id=1, name="Alpha", slug="alpha", created_by=admin.id)
    db.add(org)
    db.flush()
    admin_membership = OrganizationMembership(organization_id=1, user_id=admin.id, role="org_admin", status="active")
    member_membership = OrganizationMembership(organization_id=1, user_id=member.id, role="member", status="active")
    db.add_all([admin_membership, member_membership])
    db.commit()

    with pytest.raises(HTTPException) as last_admin:
        organizations._protect_last_admin(db, 1, admin_membership)
    assert last_admin.value.status_code == 409

    organizations.request_leave(1, db=db, user=member)
    with pytest.raises(HTTPException) as non_admin:
        organizations.list_membership_requests(1, db=db, user=member)
    assert non_admin.value.status_code == 403

    organizations.decide_membership_request(
        1, member.id, OrganizationMemberDecision(decision="approve"), db=db, reviewer=admin
    )
    db.refresh(member_membership)
    assert member_membership.status == "removed"
    assert member_membership.pending_action is None
    with pytest.raises(HTTPException) as revoked:
        organizations.list_organization_workflows(1, db=db, user=member)
    assert revoked.value.status_code == 403


def scope_fixture(db):
    owner, admin, member, outsider = seed_users(db)
    doc = Document(title='Example', file_name='x.txt', file_size=10, file_path='x', file_type='txt',
                   user_id=owner.id, organization_id=1, visibility='organization', status='completed')
    db.add_all([Organization(id=1, name='Alpha', slug='alpha', created_by=admin.id), doc])
    for u in [owner, admin, member]:
        db.add(OrganizationMembership(organization_id=1, user_id=u.id, status='active',
                                      role='org_admin' if u == admin else 'member'))
    db.commit()
    return doc, owner, admin, member, outsider


def test_doc_permissions_and_cached_chat_revoke(db):
    doc, owner, admin, member, outsider = scope_fixture(db)
    for user in (owner, admin, member):
        described = permission_service.describe_documents(db, user.id, [doc])[0]
        assert described.organization_name == 'Alpha'
        assert described.can_manage == (user != member)
    chat = {'user_id': member.id, 'source': 'library', 'source_document_id': doc.id}
    _check_session_source(db, member, chat)
    _check_session_source(db, member, {'user_id': member.id})
    with pytest.raises(HTTPException):
        _check_session_source(db, outsider, {'user_id': member.id})
    for field, value in [('is_deleted', True), ('visibility', 'private'), ('status', 'low_quality')]:
        old = getattr(doc, field)
        setattr(doc, field, value)
        with pytest.raises(HTTPException) as error:
            _check_session_source(db, member, chat)
        assert error.value.status_code == 404
        setattr(doc, field, old)
    db.query(OrganizationMembership).filter_by(user_id=member.id).one().status = 'removed'
    with pytest.raises(HTTPException):
        _check_session_source(db, member, chat)


def test_delete_preview_rechecks_membership_and_rolls_back(db):
    doc, owner, admin, member, _ = scope_fixture(db)
    assert not organizations.my_organizations(db, admin)[0]['canLeave']
    assert account_impact(db, admin)['blockers']
    db.add(OrganizationWorkflow(id='shared', name='demo', organization_id=1, owner_id=owner.id, definition='{}'))
    db.commit()
    preview = account_impact(db, owner)
    assert preview['transfers'][0]['counts'] == {'文档': 1, '工作流': 1}
    with pytest.raises(HTTPException):
        account_impact(db, owner, commit_intent=True)
    db.query(OrganizationMembership).filter_by(user_id=admin.id).one().role = 'member'
    db.query(OrganizationMembership).filter_by(user_id=member.id).one().role = 'org_admin'
    with pytest.raises(HTTPException):
        account_impact(db, owner, commit_intent=True, confirmation=preview['confirmation'])
    db.rollback()
    account_impact(db, owner, commit_intent=True, confirmation=preview['confirmation'])
    assert doc.user_id == admin.id and not owner.documents
    assert db.query(OrganizationWorkflow).one().owner_id == admin.id
    db.rollback()
    assert doc.user_id == owner.id and db.query(OrganizationWorkflow).one().owner_id == owner.id


@pytest.mark.parametrize("field", [{"transport": "stdio"}, {"localEnv": {}}, {"localArgs": []}])
def test_workflow_share_disallows_local_connection_metadata(field):
    body = {"format": "geiit-workflow-definition", "version": 4, "exportedAt": "2026-12-20",
            "workflow": {"name": "sample", "nodes": [{"agent": {"capabilities": [field]}}], "edges": []}}
    with pytest.raises(HTTPException) as rejected:
        organizations._validate_workflow_definition(body)
    assert rejected.value.detail == "workflow_template_contains_connection_data"


@pytest.mark.asyncio
async def test_lost_upload_response_does_not_duplicate_file_or_job(db, tmp_path, monkeypatch):
    from io import BytesIO
    from unittest.mock import Mock
    from uuid import uuid4

    from fastapi import UploadFile

    from app.api.routes import documents
    from app.tasks.document_tasks import process_document_task

    owner, _, other, _ = seed_users(db)
    receipt = uuid4()
    monkeypatch.setattr(documents.settings, 'UPLOAD_DIR', str(tmp_path))
    monkeypatch.setattr(documents.RedisManager, 'acquire_lock', Mock(return_value='token'))
    monkeypatch.setattr(documents.RedisManager, 'release_lock', Mock())
    monkeypatch.setattr(documents, 'acquire_document_admission', Mock(return_value=Mock()))
    monkeypatch.setattr(documents, 'release_document_admission', Mock())
    enqueue = Mock(return_value=Mock(id='test-task'))
    monkeypatch.setattr(process_document_task, 'delay', enqueue)

    async def upload(content=b'example'):
        file = UploadFile(filename='sample.txt', file=BytesIO(content))
        return await documents.upload_document(file=file, db=db, upload_id=receipt, current_user=owner, title=None,
            category='other', tags='', visibility='private', folder_id=None, organization_id=None, conflict_resolution='keep_both')

    original = await upload()
    assert (await upload()).id == original.id == documents.confirm_upload(receipt, db, owner).id
    with pytest.raises(HTTPException) as mismatch:
        await upload(b'different')
    assert mismatch.value.status_code == 409
    with pytest.raises(HTTPException) as denied:
        documents.confirm_upload(receipt, db, other)
    assert denied.value.status_code == 404
    assert db.query(Document).count() == 1
    assert len(list(tmp_path.iterdir())) == 1
    enqueue.assert_called_once_with(original.id)


def test_inactive_admin_cannot_allow_last_active_admin_to_leave_or_be_demoted(db):
    _, owner, admin, _, _ = scope_fixture(db)
    owner.is_active = False
    db.query(OrganizationMembership).filter_by(organization_id=1, user_id=owner.id).one().role = 'org_admin'
    db.commit()
    assert not organizations.my_organizations(db, admin)[0]['canLeave']
    assert account_impact(db, admin)['blockers']
    with pytest.raises(HTTPException) as denied:
        organizations.set_membership(1, admin.id, organizations.DirectMembershipUpdate(active=True, role='member'), db, admin)
    assert denied.value.status_code == 409


def test_chat_scope_separates_identical_files_and_revalidates_on_leave(db):
    from app.api.routes.chat import _get_or_create_conversation, _scoped_documents
    from app.api.routes.document_chat import _document_conversation
    doc, owner, admin, member, outsider = scope_fixture(db)
    second = Document(title=doc.title, file_name=doc.file_name, file_size=12, file_path='y', file_type='txt',
                      user_id=owner.id, organization_id=2, visibility='organization', status='completed')
    db.add_all([Organization(id=2, name='Beta', slug='beta', created_by=admin.id), second,
                OrganizationMembership(organization_id=2, user_id=member.id, status='active', role='member')])
    db.commit()
    assert _scoped_documents(db, member, 'organization:1') == [doc.id]
    assert _scoped_documents(db, member, 'organization:2') == [second.id]
    assert _scoped_documents(db, member, 'public') == []
    assert _scoped_documents(db, member, 'private') == []
    c = _get_or_create_conversation(db, member.id, None, 'Ask Alpha', 'organization:1')
    with pytest.raises(HTTPException) as mismatch:
        _get_or_create_conversation(db, member.id, c.id, 'Ask Beta', 'organization:2')
    assert mismatch.value.status_code == 409
    with pytest.raises(HTTPException):
        _document_conversation(db, member, c.id)
    personal = _get_or_create_conversation(db, member.id, None, 'Document')
    assert _document_conversation(db, member, personal.id).id == personal.id
    with pytest.raises(HTTPException):
        _document_conversation(db, outsider, personal.id)
    db.query(OrganizationMembership).filter_by(user_id=member.id, organization_id=1).one().status = 'removed'
    with pytest.raises(HTTPException) as revoked:
        _scoped_documents(db, member, c.knowledge_scope)
    assert revoked.value.status_code == 403
    assert _scoped_documents(db, member, 'organization:2') == [second.id]
