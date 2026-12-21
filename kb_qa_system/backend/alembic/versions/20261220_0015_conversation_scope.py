"""Keep retrieval scope fixed across follow-ups and regeneration."""
import sqlalchemy as sa

from alembic import op

revision = '20261220_0015'
down_revision = '20261220_0014'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('conversations', sa.Column('knowledge_scope', sa.String(40), nullable=False, server_default='all'))


def downgrade():
    op.drop_column('conversations', 'knowledge_scope')
