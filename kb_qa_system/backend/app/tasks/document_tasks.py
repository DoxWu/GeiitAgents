"""
文档处理异步任务

作用：
    定义 Celery 任务，异步执行文档处理流水线。
    上传文档后由路由触发任务，worker 在后台执行：
        解析 → 清洗 → 表格提取 → 图片处理 → 分块 → 向量化 → 状态更新

    优势：
        1. 不阻塞 HTTP 请求，上传接口立即返回
        2. 任务失败自动重试（指数退避）
        3. 支持任务状态查询和进度展示
        4. 长文档处理可分时执行，避免超时

实现方式：
    1. @celery_app.task 装饰器声明任务
    2. bind=True 使任务可访问 self（用于重试和状态更新）
    3. 失败后在原准入名额内退避重试，耗尽次数后释放名额
    4. 任务内部使用独立的数据库会话（不与 Web 请求共享）
"""

import logging
import re

from celery.exceptions import Retry
from celery.utils.time import get_exponential_backoff_interval

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.database import SessionLocal
from app.models.document import Document

logger = logging.getLogger(__name__)


def _attempt_status(db, document_id, task_id, e, *, retrying):
    """Only the owner of an outstanding job may change its admission state."""
    try:
        db.rollback()
        message = None
        if not retrying:
            # H-9: 只展示异常类型和脱敏后的简短说明，不直接返回原始异常。
            detail = re.sub(r'(?:[A-Za-z]:[\\/]|/)[^\s<>"\']+', '[路径]', str(e))
            detail = re.sub(r'(?:password|api_key|token|secret)\s*[:=]\s*\S+', '[凭据]', detail, flags=re.IGNORECASE)
            message = f"{type(e).__name__}: {detail or '文档处理失败'}"[:500]
        changed = db.query(Document).filter(
            Document.id == document_id,
            Document.is_deleted.is_(False),
            Document.status.in_(("pending", "processing")),
            Document.task_id == task_id,
        ).update({
            Document.status: "processing" if retrying else "failed",
            Document.processing_step: "queued" if retrying else "failed",
            Document.processing_progress: 0,
            Document.error_message: message,
        }, synchronize_session=False)
        db.commit()
        return bool(changed)
    except Exception:
        db.rollback()
        logger.exception("无法更新文档重试状态（document_id=%s）", document_id)
        # A transient database outage must not disable the original retry policy.
        return True


def _retry_or_fail(task, db, document_id, error):
    request = task.request
    retrying = not request.called_directly and request.retries < task.max_retries
    if not _attempt_status(db, document_id, request.id, error, retrying=retrying) or not retrying:
        return
    delay = get_exponential_backoff_interval(
        factor=1, retries=request.retries, maximum=600, full_jitter=True,
    )
    try:
        task.retry(exc=error, countdown=delay)
    except Retry:
        raise
    except Exception as dispatch_error:
        # The broker did not accept a retry. Don't strand a queued row forever.
        _attempt_status(db, document_id, request.id, dispatch_error, retrying=False)
        raise


def _is_current(document, request, parent_id=None):
    if document.status not in {"pending", "processing"}:
        return False
    if document.task_id == request.id:
        return True
    # The first delivery can race the API's task-id write. A reprocess job
    # passes ownership to its child once; later deliveries cannot take it back.
    return not request.retries and document.task_id == parent_id


# ============================================
# 任务1：处理文档
# ============================================

@celery_app.task(
    name="app.tasks.document_tasks.process_document",
    bind=True,  # 使任务可访问 self
    max_retries=settings.CELERY_TASK_MAX_RETRIES,
    time_limit=settings.CELERY_TASK_TIMEOUT,  # 硬超时
    soft_time_limit=settings.CELERY_TASK_TIMEOUT - 30,  # 软超时（提前 30s 抛异常）
    acks_late=True,  # 任务执行完成后才确认，避免 worker 崩溃丢失任务
)
def process_document_task(self, document_id: int, *, parent_id: str | None = None) -> dict:
    """
    处理文档任务（Celery 异步执行）

    作用：
        执行完整的文档处理流水线：
        解析 → 清洗 → 表格提取 → 图片处理 → 分块 → 向量化

        由上传接口触发，worker 在后台执行。
        前端可通过 task_id 查询任务状态和进度。

    实现方式：
        1. 从数据库加载文档记录
        2. 更新状态为 processing
        3. 调用 DocumentPipeline.process 执行流水线
        4. 把 chunks 传给 VectorStoreService.add_chunks 向量化
        5. 更新文档状态、质量分、块数等
        6. 重试期间保留队列名额，最终失败时释放

    参数：
        self: Task - Celery 任务实例（bind=True 时可用）
        document_id: int - 文档ID

    返回:
        dict - 处理结果摘要
            {
                "document_id": 1,
                "status": "completed",
                "chunk_count": 50,
                "quality_score": 85.5,
                "quality_issues": [],
                "duration_ms": 12000
            }

    异常:
        任务失败会抛出异常，由 Celery 自动重试
        重试次数耗尽后标记文档为 failed
    """
    logger.info(f"开始处理文档（task_id={self.request.id}, document_id={document_id}）")

    # 创建独立的数据库会话
    # 作用：Celery worker 不在 Web 请求上下文中，需要独立会话
    db = SessionLocal()

    try:
        # 1. 加载文档记录
        document = db.query(Document).filter(Document.id == document_id).with_for_update().first()
        if not document:
            logger.error(f"文档不存在: {document_id}")
            raise ValueError(f"文档不存在: {document_id}")
        if document.is_deleted:
            return {"document_id": document_id, "status": "deleted"}
        if not _is_current(document, self.request, parent_id):
            return {"document_id": document_id, "status": "superseded"}

        # 2. 更新状态为处理中
        document.status = "processing"
        document.processing_step = "parsing"
        document.processing_progress = 0
        document.task_id = self.request.id
        document.error_message = None
        db.commit()

        # 3. 执行文档处理流水线
        # 作用：调用 document_pipeline 完成解析、清洗、表格、图片、分块
        from app.services.document_pipeline.pipeline import get_document_pipeline
        pipeline = get_document_pipeline()

        # 计算文件哈希（用于去重）
        file_hash = pipeline.compute_file_hash(document.file_path)
        if file_hash:
            document.file_hash = file_hash

        # 修复 Issue 5：定义进度回调，流水线每步推进时实时写入数据库
        # 作用：此前只在 pipeline.process() 返回后才把 processing_progress 写入 DB，
        #       导致前端轮询任务状态时一直看到 0%，处理完成后又跳到 100%。
        #       修复后：流水线每开始一个步骤/更新进度时，立即 commit 到数据库，
        #       前端轮询 GET /documents/{id}/task-status 即可看到增量进度。
        def on_progress(step: str, progress: int) -> None:
            try:
                # 重新查询避免 detached instance
                doc = db.query(Document).filter(Document.id == document_id).first()
                if doc and doc.status == "processing" and step != "failed":
                    doc.processing_step = step
                    doc.processing_progress = progress
                    db.commit()
            except Exception as cb_err:
                logger.warning(f"进度回调写入DB失败（doc_id={document_id}）: {cb_err}")
                db.rollback()

        ctx = pipeline.process(
            file_path=document.file_path,
            file_type=document.file_type,
            file_name=document.file_name,
            document_id=document.id,
            document_title=document.title,
            progress_callback=on_progress,
        )

        # 4. 把处理进度同步到数据库
        # 作用：前端可通过文档详情接口查看处理进度
        if ctx.processing_step == "failed":
            detail = "; ".join(ctx.quality_issues) if ctx.quality_issues else "处理流水线执行失败（未知原因）"
            raise RuntimeError(f"文档处理失败: {detail}")
        document.processing_step = ctx.processing_step
        document.processing_progress = ctx.processing_progress
        document.quality_score = ctx.quality_score
        document.quality_issues = ctx.quality_issues if ctx.quality_issues else None
        db.commit()

        # 6. 向量化并存入 pgvector
        # 作用：把分块交给向量存储服务
        # C-5 修复：入库前先删除旧分块，保证幂等
        # 作用：Celery 重试时若不清理旧分块，add_chunks 会重复插入，导致向量重复
        #       （检索结果重复、存储浪费）。修复后：先 delete_document_chunks（幂等），
        #       再 add_chunks。即使重试 N 次，最终向量数据仍为单份。
        #       首次处理时无旧分块，delete 是 no-op，开销可忽略。
        chunk_count = 0
        if ctx.chunks:
            # 修复 Issue 5：向量化阶段更新进度，避免进度条卡在 85%
            try:
                document.processing_step = "embedding"
                document.processing_progress = 90
                db.commit()
            except Exception:
                db.rollback()

            from app.services.vector_store import get_vector_store
            vector_store = get_vector_store()

            # C-5: 先清理旧分块（处理重试场景）
            # 作用：首次处理时无旧分块，delete 是 no-op；重试时清理上次的部分插入
            #       delete 失败不阻塞 add（降级策略，最坏情况是重复，与原状态一致）
            try:
                vector_store.delete_document_chunks(document.id)
            except Exception as e:
                logger.warning(
                    f"清理旧分块失败（doc_id={document.id}），继续插入: {e}"
                )

            chunk_dicts = ctx.to_chunk_dicts()
            chunk_count = vector_store.add_chunks(chunk_dicts, document_id=document.id)

        # 7. 更新文档为完成状态
        # A deleted candidate must never retire the source after a slow parse.
        document = db.query(Document).filter(Document.id == document_id).populate_existing().with_for_update().first()
        if not document or document.is_deleted:
            return {"document_id": document_id, "status": "deleted"}
        if document.task_id != self.request.id or document.status != "processing":
            return {"document_id": document_id, "status": "superseded"}
        document.status = "completed"
        document.chunk_count = chunk_count
        document.content = ctx.cleaned_text[:100000] if ctx.cleaned_text else None  # 限制长度
        # 计算 total_tokens
        total_tokens = sum(c.token_count for c in ctx.chunks)
        document.total_tokens = total_tokens
        # 8. 标记低质量文档
        if not chunk_count or ctx.quality_score < settings.DOCUMENT_QUALITY_THRESHOLD:
            document.status = "low_quality"
            if not chunk_count:
                document.quality_issues = [*(document.quality_issues or []), "未提取到可检索的正文片段"]
            logger.warning("文档不满足问答条件（doc_id=%s, score=%s, chunks=%s）",
                           document_id, ctx.quality_score, chunk_count)

        if document.status == "completed":
            document.quality_requested_at = None
        # A31: success and old-version retirement share one commit. On failure
        # the old document and vectors remain active; new partial vectors stay hidden.
        from app.services.document_lifecycle import activate_replacement
        activate_replacement(db, document)
        db.commit()

        result = {
            "document_id": document.id,
            "status": document.status,
            "chunk_count": chunk_count,
            "quality_score": ctx.quality_score,
            "quality_issues": document.quality_issues or [],
            "duration_ms": ctx.total_duration_ms,
            "page_count": len(ctx.pages),
            "table_count": len(ctx.tables),
            "image_count": len(ctx.images),
        }

        logger.info(
            f"文档处理完成（document_id={document_id}）: "
            f"status={document.status}, chunks={chunk_count}, "
            f"quality={ctx.quality_score}, duration={ctx.total_duration_ms}ms"
        )

        return result

    except Exception as error:
        logger.warning("文档处理出错（document_id=%s, attempt=%s）", document_id, self.request.retries + 1)
        _retry_or_fail(self, db, document_id, error)
        raise

    finally:
        db.close()


# ============================================
# 任务2：重新处理文档
# ============================================

@celery_app.task(
    name="app.tasks.document_tasks.reprocess_document",
    bind=True,
    max_retries=settings.CELERY_TASK_MAX_RETRIES,
    time_limit=settings.CELERY_TASK_TIMEOUT,
    soft_time_limit=settings.CELERY_TASK_TIMEOUT - 30,
    acks_late=True,
)
def reprocess_document_task(self, document_id: int) -> dict:
    """
    重新处理文档任务

    作用：
        删除旧的分块数据，重新执行处理流水线。
        用于文档处理失败后重试、或调整处理参数后重新处理。

    实现方式：
        1. 删除旧的向量数据
        2. 重置文档状态
        3. 调用 process_document_task 重新处理

    参数：
        self: Task - Celery 任务实例
        document_id: int - 文档ID

    返回:
        dict - 处理结果摘要
    """
    logger.info(f"重新处理文档（document_id={document_id}）")

    db = SessionLocal()
    try:
        document = db.query(Document).filter(Document.id == document_id).with_for_update().first()
        if not document or document.is_deleted:
            return {"document_id": document_id, "status": "deleted"}
        if not _is_current(document, self.request):
            return {"document_id": document_id, "status": "superseded"}
        document.task_id = self.request.id
        db.commit()

        # 1. 删除旧的向量数据
        # 作用：避免新旧数据共存导致检索重复
        try:
            from app.services.vector_store import get_vector_store
            vector_store = get_vector_store()
            vector_store.delete_document_chunks(document_id)
            logger.info(f"已删除文档 {document_id} 的旧分块数据")
        except Exception as e:
            logger.warning(f"删除旧分块数据失败（可忽略）: {e}")

        # 2. 重置文档状态
        document.status = "pending"
        document.processing_step = "uploaded"
        document.processing_progress = 0
        document.chunk_count = 0
        document.total_tokens = 0
        document.error_message = None
        document.quality_score = None
        document.quality_issues = None
        db.commit()

        # L-3: 异步交给独立的处理任务，不在当前 worker 内同步执行流水线。
        task = process_document_task.delay(document_id, parent_id=self.request.id)
    except Exception as error:
        _retry_or_fail(self, db, document_id, error)
        raise
    finally:
        db.close()

    logger.info(f"已派发文档处理任务（document_id={document_id}, task_id={task.id}）")
    return {
        "document_id": document_id,
        "status": "processing",
        "task_id": task.id,
        "message": "文档重处理已启动，请轮询文档状态获取进度",
    }


# ============================================
# 任务3：批量处理文档
# ============================================

@celery_app.task(
    name="app.tasks.document_tasks.batch_process_documents",
    bind=True,
    time_limit=settings.CELERY_TASK_TIMEOUT,
    soft_time_limit=settings.CELERY_TASK_TIMEOUT - 30,
)
def batch_process_documents_task(self, document_ids: list) -> dict:
    """
    批量处理文档任务

    作用：
        将文档逐条交给受限的 document 队列，不在一个 worker 进程中同步处理整批。

    参数：
        self: Task - Celery 任务实例
        document_ids: list - 文档ID列表

    返回:
        dict - 批量处理结果
            {"total": 10, "queued": 8, "failed": 2, "failed_ids": [3, 7]}
    """
    from app.services.document_queue import acquire_document_admission, release_document_admission

    document_ids = list(dict.fromkeys(document_ids))
    logger.info("批量派发 %s 个文档", len(document_ids))
    if len(document_ids) > settings.DOCUMENT_MAX_OUTSTANDING_GLOBAL:
        return {
            "total": len(document_ids),
            "queued": 0,
            "failed": len(document_ids),
            "failed_ids": document_ids,
            "reason": "batch_exceeds_document_queue_limit",
        }

    queued_ids = []
    failed_ids = []

    for doc_id in document_ids:
        db = SessionLocal()
        lease = None
        row_marked = False
        try:
            document = db.query(Document).filter(Document.id == doc_id).first()
            if not document or document.is_deleted:
                failed_ids.append(doc_id)
                continue
            if document.status in {"pending", "processing"}:
                failed_ids.append(doc_id)
                continue

            lease = acquire_document_admission(
                db, document.user_id, exclude_document_id=doc_id
            )
            document.status = "processing"
            document.processing_step = "queued"
            document.processing_progress = 0
            document.error_message = None
            document.task_id = None
            lease.ensure_valid()
            db.commit()
            row_marked = True
            release_document_admission(lease)
            lease = None

            task = process_document_task.delay(doc_id)
            queued_ids.append(doc_id)
            try:
                document.task_id = task.id
                db.commit()
            except Exception:
                db.rollback()
                logger.warning("记录批量文档 task_id 失败，任务仍已派发（document_id=%s）", doc_id)
        except Exception as e:
            logger.warning("文档批量派发失败（document_id=%s）: %s", doc_id, e)
            db.rollback()
            document = db.query(Document).filter(Document.id == doc_id).first()
            if row_marked and document and document.status == "processing" and document.processing_step == "queued":
                document.status = "failed"
                document.error_message = "任务触发失败，请稍后重试"
                db.commit()
            failed_ids.append(doc_id)
        finally:
            release_document_admission(lease)
            db.close()

    result = {
        "total": len(document_ids),
        "queued": len(queued_ids),
        "failed": len(failed_ids),
        "failed_ids": failed_ids,
    }

    logger.info("文档批量派发完成：queued=%s failed=%s", len(queued_ids), len(failed_ids))
    return result


# ============================================
# 任务4：清理过期数据
# ============================================

@celery_app.task(
    name="app.tasks.document_tasks.cleanup_expired_data",
    time_limit=3600,  # 1 小时超时
)
def cleanup_expired_data_task() -> dict:
    """
    清理过期数据任务（定时执行）

    作用：
        清理过期数据，释放存储空间：
        1. 清理软删除超过 30 天的文档
        2. 清理孤立的图片文件
        3. 清理过期的任务结果

    实现方式：
        1. 查询 is_deleted=True 且 deleted_at 超过 30 天的文档
        2. 删除文件和数据库记录
        3. 统计清理数量

    返回:
        dict - 清理结果
    """
    from datetime import datetime, timedelta

    from app.services.document_lifecycle import uploaded_file

    logger.info("开始清理过期数据")

    db = SessionLocal()
    try:
        # 30 天前
        threshold = datetime.now() - timedelta(days=30)

        # 查询软删除超过 30 天的文档
        expired_docs = db.query(Document).filter(
            Document.is_deleted.is_(True),
            Document.deleted_at < threshold,
        ).all()

        cleaned_count = 0
        for doc in expired_docs:
            # 删除文件
            try:
                # 恢复旧版备份时，已删除记录可能仍保留源实例绝对路径。
                path = uploaded_file(doc.file_path, settings.UPLOAD_DIR)
                if path and not db.query(Document.id).filter(
                    Document.id != doc.id, Document.file_path == doc.file_path,
                    Document.is_deleted.is_(False),
                ).first():
                    path.unlink(missing_ok=True)
            except Exception as e:
                logger.warning(f"删除文件失败（doc_id={doc.id}）: {e}")

            # 删除向量数据
            try:
                from app.services.vector_store import get_vector_store
                get_vector_store().delete_document_chunks(doc.id)
            except Exception as e:
                logger.warning(f"删除向量失败（doc_id={doc.id}）: {e}")

            # 删除数据库记录
            db.delete(doc)
            cleaned_count += 1

        db.commit()

        result = {
            "cleaned_documents": cleaned_count,
            "threshold_days": 30,
        }

        logger.info(f"清理完成：删除 {cleaned_count} 个过期文档")
        return result

    finally:
        db.close()
