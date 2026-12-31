"""Bounded, per-question excerpts for a single already-authorized document."""

import base64
import math
import re
import zlib
from dataclasses import dataclass

# Python Unicode code points. This is the document budget, not a token count.
CONTEXT_CHARS = 50_000
MAX_UPLOAD_TEXT_BYTES = 16 * 1024 * 1024
_BLOCK = 3000
_MARGIN = 120
_COUNT = CONTEXT_CHARS // (_BLOCK + 2 * _MARGIN + 50)
_WORD = re.compile(r"[\u3400-\u9fff]+|[^\W_\u3400-\u9fff]+", re.UNICODE)
_IGNORED = frozenset("of the for a an how what which where and to are is this that please file document 文档 内容 什么 多少 哪些 如何 请问 是否 为什么".split())


def pack_text(text: str) -> dict:
    """Use the old representation for short inputs and bound long session storage."""
    if not text.strip():
        raise ValueError("没有可供提问的文字，请核对文档提取结果。")
    if len(text) <= CONTEXT_CHARS:
        return {"text": text}
    raw = text.encode("utf-8")
    if len(raw) > MAX_UPLOAD_TEXT_BYTES:
        raise ValueError("临时文档解析后的文字超过 16 MiB，请分段上传或改用已入库文档。")
    return {"compressed_text": base64.b64encode(zlib.compress(raw, 3)).decode("ascii")}


def unpack_text(session: dict) -> str:
    value = session.get("compressed_text")
    if value is None:
        text = session.get("text")
        return text if isinstance(text, str) else ""
    if not isinstance(value, str) or len(value) > 24 * 1024 * 1024:
        return ""
    try:
        decoder = zlib.decompressobj()
        raw = decoder.decompress(base64.b64decode(value, validate=True), MAX_UPLOAD_TEXT_BYTES + 1)
        if not decoder.eof or decoder.unused_data or len(raw) > MAX_UPLOAD_TEXT_BYTES:
            return ""
        return raw.decode("utf-8")
    except (ValueError, zlib.error):
        return ""


@dataclass(frozen=True)
class Excerpt:
    # Internal offsets are zero-based with an exclusive end.
    start: int
    end: int
    text: str

    def render(self, number: int) -> str:
        return f"【片段{number} · 字符{self.start + 1}–{self.end}】\n{self.text}"

    def source(self) -> dict:
        return {"kind": "document_excerpt", "start": self.start + 1, "end": self.end, "text": self.text}


@dataclass(frozen=True)
class Reading:
    text: str
    excerpts: list[Excerpt]


def _spread(count: int, take: int) -> list[int]:
    if count <= take:
        return list(range(count))
    if take <= 1:
        return [0] if take else []
    return [round(i * (count - 1) / (take - 1)) for i in range(take)]


def find_matches(text: str, keyword: str, after: int) -> dict:
    """Page over literal, non-overlapping occurrences without building a full match list."""
    if not keyword.strip() or not 0 <= after <= len(text):
        raise ValueError("查找范围无效，请重新开始。")
    # Use original offsets even for scripts whose casefold changes character length.
    pattern = re.compile(re.escape(keyword), re.IGNORECASE)
    items = []
    for match in pattern.finditer(text, after):
        if len(items) == 8:
            return {"items": items, "next_cursor": items[-1]["match_end"]}
        lower = max(0, match.start() - 350)
        upper = min(len(text), match.end() + 650)
        items.append({
            "start": lower + 1, "end": upper, "text": text[lower:upper],
            "match_start": match.start() + 1, "match_end": match.end(),
        })
    return {"items": items, "next_cursor": None}


def _terms(question: str, limit: int = 32) -> list[str]:
    """Keep distinctive terms at both ends of a long question, without a model."""
    words = _WORD.findall(question.casefold())
    candidates: dict[str, None] = {}
    for word in words:
        if (1 < len(word) <= 80 or word.isdigit() and len(word) == 1) and word not in _IGNORED:
            candidates[word] = None
        if len(word) >= 3 and "\u3400" <= word[0] <= "\u9fff":
            for n in (3, 2):
                for i in range(len(word) - n + 1):
                    part = word[i:i + n]
                    if part not in _IGNORED:
                        candidates[part] = None
    if not candidates:
        return [word for word in words if len(word) == 1][:limit]
    terms = list(candidates)
    return [terms[i] for i in _spread(len(terms), limit)]


def _rank(text: str, question: str, follow_up: str, count: int) -> list[int]:
    """Rank by matching distinct query terms, downweighting recurring boilerplate."""
    terms = {term: 1.0 for term in _terms(question)}
    if follow_up:
        for term in _terms(follow_up, limit=8):
            terms.setdefault(term, 0.25)
    if not terms:
        return []
    hits = {term: [] for term in terms}
    for i in range(count):
        start = i * _BLOCK
        window = text[max(0, start - _MARGIN):start + _BLOCK + _MARGIN].casefold()
        for term, indices in hits.items():
            if term in window:
                indices.append(i)
    scores: dict[int, float] = {}
    for term, indices in hits.items():
        if not indices or len(indices) == count:
            continue
        weight = terms[term] * min(6, len(term)) * math.log((count + 1) / (len(indices) + 0.5))
        for index in indices:
            scores[index] = scores.get(index, 0) + weight
    return sorted(scores, key=lambda i: -scores[i])


def read_context(
    text: str, question: str, *, mode: str = "auto", start: int | None = None,
    end: int | None = None, previous_question: str = "",
) -> Reading:
    """Keep short documents intact. For longer ones always consider the entire source."""
    if not text.strip():
        raise ValueError("文档内容为空，请重新选择文件。")
    if mode == "range":
        if (type(start) is not int or type(end) is not int or not 1 <= start <= end <= len(text)
                or end - start + 1 > CONTEXT_CHARS):
            raise ValueError(f"请在 1 至 {len(text)} 之间选择连续范围，每次最多 {CONTEXT_CHARS} 字符。")
        part = Excerpt(start - 1, end, text[start - 1:end])
        if not part.text.strip():
            raise ValueError("所选范围没有可读内容，请调整后再试。")
        return Reading(part.render(1), [part])
    if mode not in ("auto", "overview") or start is not None or end is not None:
        raise ValueError("请选择有效的文档阅读范围。")
    if len(text) <= CONTEXT_CHARS:
        return Reading(text, [])
    count = math.ceil(len(text) / _BLOCK)
    ranked = _rank(text, question, previous_question, count) if mode == "auto" else []
    # Include both ends and spread the remaining coverage over the document.
    # Include context across block boundaries, but emit each character only once.
    chosen = {*_spread(count, 4), *ranked[:_COUNT - 4]} if ranked else set()
    for index in _spread(count, _COUNT):
        if len(chosen) >= _COUNT:
            break
        chosen.add(index)
    parts: list[Excerpt] = []
    for index in sorted(chosen):
        lower = max(0, index * _BLOCK - _MARGIN)
        upper = min(len(text), (index + 1) * _BLOCK + _MARGIN)
        if parts and lower < parts[-1].end:
            lower = parts[-1].end
        if lower < upper and text[lower:upper].strip():
            parts.append(Excerpt(lower, upper, text[lower:upper]))
    if not parts:
        # A sparse file may have only a single nonempty line between sample points.
        lower = len(text) - len(text.lstrip())
        upper = min(len(text), lower + _BLOCK)
        parts.append(Excerpt(lower, upper, text[lower:upper]))
    return Reading("\n\n".join(p.render(i) for i, p in enumerate(parts, 1)), parts)
