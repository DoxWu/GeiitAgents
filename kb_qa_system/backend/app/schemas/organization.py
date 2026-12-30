from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class OrganizationCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)
    slug: str = Field(pattern=r"^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$")
    description: str = Field(default="", max_length=500)

    @field_validator("name", "slug")
    @classmethod
    def trim_values(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Value cannot be empty")
        return value


class OrganizationPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    is_active: bool | None = Field(default=None, alias="isActive")

    @field_validator("name", "description", "is_active")
    @classmethod
    def valid_patch(cls, value):
        if value is None or (isinstance(value, str) and value and not value.strip()):
            raise ValueError("Invalid organization field")
        return value


class OrganizationMemberDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["approve", "reject"]
    expectedAction: Literal["join", "leave"] | None = None
    expectedRequestedAt: str | None = Field(default=None, max_length=50)


class DirectMembershipUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    active: bool
    role: Literal["member", "org_admin"] = "member"


class MembershipRoleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["member", "org_admin"]


class OrganizationWorkflowRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    definition: dict[str, Any]

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Workflow name cannot be empty")
        return value
