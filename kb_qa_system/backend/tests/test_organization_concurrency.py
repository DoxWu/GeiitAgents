"""Opt-in races on the disposable pgvector cluster used by test_ops."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session
from test_ops import live, seeded  # noqa: F401

from app.api.routes import organizations as routes
from app.models.organization import Organization, OrganizationMembership, OrganizationWorkflow
from app.models.user import User
from app.services.account_handover import account_impact


@pytest.fixture
def cluster(live):  # noqa: F811
    cfg = seeded(live[0])
    engine = create_engine(make_url(cfg.DATABASE_URL).set(drivername="postgresql+psycopg"),
                           connect_args={"options": "-c lock_timeout=5000 -c statement_timeout=10000"})
    try:
        with Session(engine) as db:
            db.add(Organization(id=1, name="Race", slug="race"))
            for uid in (10, 20, 30):
                db.add(User(id=uid, username=f"user{uid}", email=f"u{uid}@example.invalid", hashed_password="fixture"))
            db.flush()
            for uid in (10, 20):
                db.add(OrganizationMembership(organization_id=1, user_id=uid, status="active", role="org_admin"))
                db.add(OrganizationWorkflow(id=str(uid), name="flow", organization_id=1, owner_id=uid, definition="{}"))
            db.commit()
        yield engine
    finally:
        engine.dispose()


@pytest.mark.parametrize("other", ["delete", "remove", "leave"])
def test_two_admins_cannot_remove_each_other_or_drop_assets(cluster, other):
    if other == "leave":
        with Session(cluster) as db:
            routes.request_leave(1, db, db.get(User, 20))
    barrier = Barrier(2, timeout=10)

    def act(uid):
        with Session(cluster) as db:
            user = db.get(User, uid)
            token = account_impact(db, user)["confirmation"]
            admin = db.query(User).filter_by(is_superuser=True).one()
            barrier.wait()
            try:
                if uid == 10 or other == "delete":
                    account_impact(db, user, commit_intent=True, confirmation=token)
                    db.delete(user)
                    db.commit()
                elif other == "leave":
                    routes.decide_membership_request(1, uid, routes.OrganizationMemberDecision(decision="approve"), db, admin)
                else:
                    routes.set_membership(1, uid, routes.DirectMembershipUpdate(active=False), db, admin)
                return 200
            except HTTPException as error:
                db.rollback()
                return error.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(act, (10, 20))) == [200, 409]
    with Session(cluster) as db:
        survivor = db.query(OrganizationMembership).filter_by(status="active", role="org_admin").one()
        assert db.get(User, survivor.user_id).is_active
        flows = db.query(OrganizationWorkflow).all()
        assert len(flows) == 2
        assert all(db.get(User, flow.owner_id) for flow in flows)
        if other == "delete" or survivor.user_id == 20:
            assert {flow.owner_id for flow in flows} == {survivor.user_id}


def test_waiting_reviewer_cannot_approve_after_demotion(cluster):
    with Session(cluster) as db:
        routes.request_join(1, db, db.get(User, 30))
    waiting = Event()

    def approve():
        with Session(cluster) as db:
            def observe(conn, cursor, statement, parameters, context, executemany):
                if "FOR UPDATE" in statement:
                    waiting.set()

            event.listen(db.connection(), "before_cursor_execute", observe)
            with pytest.raises(HTTPException) as denied:
                routes.decide_membership_request(1, 30, routes.OrganizationMemberDecision(decision="approve"),
                                                 db, db.get(User, 10))
            assert denied.value.status_code == 403

    with ThreadPoolExecutor(max_workers=1) as pool, Session(cluster) as db:
        routes._lock_organization(db, 1)
        db.query(OrganizationMembership).filter_by(user_id=10).one().role = "member"
        db.flush()
        job = pool.submit(approve)
        assert waiting.wait(timeout=5)
        db.commit()
        job.result(timeout=10)
        assert db.query(OrganizationMembership).filter_by(user_id=30).one().status == "pending"
