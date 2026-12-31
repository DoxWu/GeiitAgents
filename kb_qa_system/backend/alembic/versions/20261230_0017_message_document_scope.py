"""Keep each single-document thread separate inside an existing conversation."""
import sqlalchemy as sa

from alembic import op

revision = "20261230_0017"
down_revision = "20261229_0016"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("messages", sa.Column("document_chat_scope", sa.String(32), nullable=True))


def downgrade():
    op.drop_column("messages", "document_chat_scope")
