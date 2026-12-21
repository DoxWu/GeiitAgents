"""Keep a per-uploader request identifier in the same transaction as the document."""
import sqlalchemy as sa

from alembic import op

revision = "20261220_0014"
down_revision = "20261029_0013"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("documents", sa.Column("upload_receipt", sa.String(64), nullable=True))
    op.create_index("ix_documents_upload_receipt", "documents", ["upload_receipt"], unique=True)


def downgrade():
    op.drop_index("ix_documents_upload_receipt", table_name="documents")
    op.drop_column("documents", "upload_receipt")
