"""Track outstanding document quality requests without storing reporter identities."""
import sqlalchemy as sa

from alembic import op

revision = '20261229_0016'
down_revision = '20261220_0015'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('documents', sa.Column('quality_requested_at', sa.DateTime(), nullable=True))


def downgrade():
    op.drop_column('documents', 'quality_requested_at')
