"""Preview and atomically hand over only live organization assets on account deletion."""
import json
from collections import defaultdict
from hashlib import sha256

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.capability import SharedCapability
from app.models.document import Document
from app.models.organization import Organization, OrganizationMembership, OrganizationWorkflow
from app.models.shared_agent import SharedAgent
from app.models.user import User


def account_impact(db: Session, user: User, *, commit_intent=False, confirmation=None):
    owned = [(Document, Document.user_id, '文档'), (SharedAgent, SharedAgent.owner_id, '智能体'),
             (SharedCapability, SharedCapability.owner_id, '工具与技能'),
             (OrganizationWorkflow, OrganizationWorkflow.owner_id, '工作流')]
    locked_ids = set()
    if commit_intent:
        # Two departing admins may be each other's successor. Serialize on their
        # common organizations *before* taking a user lock or updating owner FKs.
        related = db.query(OrganizationMembership.organization_id).filter_by(user_id=user.id).union(
            *(db.query(model.organization_id).filter(owner == user.id) for model, owner, _ in owned)
        )
        locked_ids = {row.id for row in db.query(Organization.id).filter(
            Organization.id.in_(related)).order_by(Organization.id).with_for_update()}
        if not db.query(User.id).filter(User.id == user.id).with_for_update().first():
            raise HTTPException(409, detail='account_already_deleted')

    def rows(query):
        return (query.populate_existing().with_for_update() if commit_intent else query).all()

    memberships = rows(db.query(OrganizationMembership).filter_by(user_id=user.id, status='active')
                       .order_by(OrganizationMembership.organization_id))
    admin_ids = {m.organization_id for m in memberships if m.role == 'org_admin'}
    assets = defaultdict(list)
    public = []
    private_count = 0
    for model, owner, label in owned:
        for item in rows(db.query(model).filter(owner == user.id).order_by(model.id)):
            if isinstance(item, Document):
                if item.is_deleted or item.visibility == 'private':
                    private_count += 1
                    continue
                if item.visibility == 'organization' and item.organization_id is None:
                    # An orphan cannot be silently assigned to another organization.
                    assets[None].append((label, item))
                    continue
            if item.organization_id is None:
                public.append((label, item.id))
            else:
                assets[item.organization_id].append((label, item))

    ids = admin_ids | set(assets)
    # A new assignment between discovery and the user lock needs a fresh
    # preview. Do not acquire more organization locks out of order.
    if commit_intent and not (ids - {None}).issubset(locked_ids):
        raise HTTPException(409, detail={'error': {'code': 'HANDOVER_REQUIRED',
                                             'message': '组织归属已改变，请重新打开注销预检并确认。'}})
    organizations = {org.id: org.name for org in db.query(Organization).populate_existing().filter(
        Organization.id.in_(ids))}
    successors = {}
    admins = db.query(OrganizationMembership.organization_id, User.id, User.username).join(
        User, OrganizationMembership.user_id == User.id).filter(
        OrganizationMembership.organization_id.in_(ids), OrganizationMembership.status == 'active',
        OrganizationMembership.role == 'org_admin', User.is_active.is_(True), User.id != user.id,
    ).order_by(OrganizationMembership.organization_id, User.id)
    for org_id, successor_id, username in admins:
        successors.setdefault(org_id, (successor_id, username))

    transfers, blockers, signature = [], [], []
    for org_id in sorted(ids, key=lambda k: k or 0):
        name = organizations.get(org_id, '已失联的组织')
        if org_id not in successors:
            blockers.append(f'{name}：请先由总管理员任命其他在职子管理员。')
            continue
        if not assets[org_id]:
            continue
        successor_id, username = successors[org_id]
        counts = defaultdict(int)
        for label, item in assets[org_id]:
            counts[label] += 1
            signature.append((org_id, successor_id, label, item.id, str(getattr(item, 'updated_at', None))))
            if isinstance(item, Document) and item.status in ('pending', 'processing'):
                blockers.append(f'{name}：请等待文档处理结束再交接。')
        transfers.append({'organization': name, 'recipient': username, 'counts': dict(counts)})
    token = sha256(json.dumps([user.id, signature, public, transfers]).encode()).hexdigest()
    if commit_intent:
        if blockers or ((public or transfers or confirmation) and confirmation != token):
            message = blockers[0] if blockers else '共享资源或接任人发生变化，请重新打开注销预检并确认。'
            raise HTTPException(409, detail={'error': {'code': 'HANDOVER_REQUIRED', 'message': message}})
        for org_id, group in assets.items():
            for _, item in group:
                if isinstance(item, Document):
                    item.user_id = successors[org_id][0]
                    item.folder_id = None
                else:
                    item.owner_id = successors[org_id][0]
        db.flush()
        db.expire(user, ['documents'])
    return {'transfers': transfers, 'blockers': sorted(set(blockers)), 'private_documents': private_count,
            'public_count': len(public), 'confirmation': token}
