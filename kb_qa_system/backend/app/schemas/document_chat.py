"""
文档对话相关 Schema

作用：
    定义文档对话功能的请求和响应数据模型。
    用户上传文件后，系统解析文本放入 LLM 上下文，支持针对文档内容提问。
"""

from pydantic import BaseModel, Field, field_validator
from typing import Literal, Optional


class DocumentChatUploadResponse(BaseModel):
    """文档上传响应"""
    session_id: str = Field(..., description="文档对话会话ID，用于后续提问")
    file_name: str = Field(..., description="文件名")
    file_type: str = Field(..., description="文件类型")
    file_size: int = Field(..., description="文件大小（字节）")
    char_count: int = Field(..., description="解析后的文本字符数")
    truncated: bool = Field(False, description="文档是否因过长被截断")
    context_mode: Literal["full", "excerpts"] = Field("full", description="每轮使用全文或从全文中选段")
    context_limit: int = Field(50000, description="每轮文档正文字符预算")
    can_search: bool = Field(True, description="可在提问前按关键词查找原文")


class DocumentChatRequest(BaseModel):
    """文档对话提问请求"""
    session_id: str = Field(..., min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$", description="文档对话会话ID")
    question: str = Field(..., min_length=1, max_length=2000, description="问题内容")
    conversation_id: Optional[int] = Field(None, ge=1, description="对话ID（首次提问可不传，后端自动创建）")
    reading_mode: Literal["auto", "overview", "range"] = "auto"
    new_attachment: bool = Field(False, description="用户刚在已有对话中选择新材料")
    start_char: int | None = Field(None, ge=1, strict=True, description="起始字符，从 1 开始")
    end_char: int | None = Field(None, ge=1, strict=True, description="结束字符，包含该位置")

    @field_validator("question")
    @classmethod
    def require_question(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("问题内容不能为空白")
        return value.strip()


class ResumeDocumentRequest(BaseModel):
    conversation_id: int = Field(..., ge=1)


class FindDocumentTextRequest(BaseModel):
    session_id: str = Field(..., min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    keyword: str = Field(..., min_length=1, max_length=150)
    after: int = Field(0, ge=0, strict=True, description="上一页最后一个匹配的结束字符")

    @field_validator("keyword")
    @classmethod
    def require_keyword(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("请输入需要查找的内容")
        return value.strip()


class DocumentMatch(BaseModel):
    start: int
    end: int
    text: str
    match_start: int
    match_end: int


class DocumentMatches(BaseModel):
    items: list[DocumentMatch]
    next_cursor: int | None = None


class DocumentFromLibraryRequest(BaseModel):
    """
    从文档库选择文档进行对话的请求

    作用：
        用户选择个人文档库或公共文档库中已处理的文档，
        复用其已清洗的全文内容进行文档对话，无需重新上传和解析。

    字段说明：
        document_id: 文档ID（必须是 status=completed 且当前用户有权访问的文档）
    """
    document_id: int = Field(..., gt=0, description="文档库中的文档ID")
