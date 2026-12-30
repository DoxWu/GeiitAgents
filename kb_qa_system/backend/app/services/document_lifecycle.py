"""Switch an indexed replacement inside the final document transaction."""
from datetime import datetime
from pathlib import Path

from app.models import Document, DocumentChunk


def uploaded_file(stored: str, upload_dir: str) -> Path | None:
    """Preserve subdirectories and never substitute another file with the same name."""
    try:
        root = Path(upload_dir).resolve(strict=True)
        path = Path(stored)
        if path.parent == Path('.'):
            path = root / path
        resolved = path.resolve(strict=True)
        if resolved.is_relative_to(root) and resolved.is_file() and not path.is_symlink():
            return resolved
    except (OSError, RuntimeError, ValueError):
        return None
    return None


def activate_replacement(db, document):
    source_id = document.supersedes_document_id
    if source_id is None:
        return
    if document.status == 'low_quality' and not document.is_deleted:
        # Keep this candidate available for review/reprocessing, but never
        # retire the original until the replacement is usable for answers.
        return
    if document.is_deleted or document.status != 'completed' or document.chunk_count < 1:
        raise ValueError('replacement is not ready')
    source = db.query(Document).filter(Document.id == source_id).populate_existing().with_for_update().first()
    if (not source or source.is_deleted or source.status in ('pending', 'processing')
            or (source.user_id, source.visibility, source.organization_id)
            != (document.user_id, document.visibility, document.organization_id)):
        raise ValueError('replacement source changed')
    source.quality_requested_at = None
    source.is_deleted = True
    source.deleted_at = datetime.now()
    source.status = 'deleted'
    db.query(DocumentChunk).filter(DocumentChunk.document_id == source.id).delete(synchronize_session=False)
    document.supersedes_document_id = None
    document.metadata_ = {**(document.metadata_ or {}), 'replaced_document_id': source_id}
