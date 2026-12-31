export type ModelCapabilityState = 'unknown' | 'supported' | 'unsupported';

export interface ModelCapabilityEvidence {
  state: ModelCapabilityState;
  testedAt?: string;
  fingerprint?: string;
  value?: number;
}

export interface ModelCapabilities {
  text?: ModelCapabilityEvidence;
  toolCalls?: ModelCapabilityEvidence;
  vision?: ModelCapabilityEvidence;
  contextWindow?: ModelCapabilityEvidence;
  maxOutputTokens?: ModelCapabilityEvidence;
}

export interface ModelProfile {
  id: string;
  name: string;
  mode: "relay" | "local" | "direct";
  baseUrl: string;
  model: string;
  imageModel?: string;
  maxTokens?: number;
  textTestedAt?: string;
  toolTestedAt?: string;
  imageDraft?: import('@/officeTasks/composition').ImageStudioDraft | null;
  capabilities?: ModelCapabilities;
  hasKey: boolean;
}

export interface WorkMessage {
  finishReason?: import('@/services/modelStream').FinishReason;
  id: string;
  role: "user" | "assistant";
  content: string;
  images?: WorkImage[];
  createdAt: string;
  model?: string;
}

export interface WorkImage {
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  dataUrl: string;
  bytes: number;
}

// Generated outputs are deliberately separate from raster model inputs.
export interface GeneratedWorkImage extends Omit<WorkImage, 'mimeType'> {
  mimeType: WorkImage['mimeType'] | 'image/svg+xml' | 'image/gif';
}

export interface ModelImagePart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export type ModelMessageContent = string | ModelImagePart[];

export interface WorkConversation {
  kind?: 'knowledge-answer';
  id: string;
  title: string;
  profileId: string;
  messages: WorkMessage[];
  updatedAt: string;
}

export type TaskStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export interface TaskRun {
  id: string;
  type: 'document.generate-markdown' | 'chart.generate' | 'office.tools' | 'workflow.run';
  workflow?: { definition: import('@/workflows/definition').WorkflowDefinition; input: import('@/workflows/definition').WorkflowInput };
  officeInput?: import('@/officeTasks/toolRunner').OfficeToolInput;
  outputFormat?: import('@/officeTasks/document').DocumentOutputFormat;
  summary?: string;
  chartReview?: {
    profileId: string;
    model: string;
    answer: string;
    reviewedAt: string;
    imageSha256: string;
    artifactSha256: string;
  };
  chartInput?: import('@/officeTasks/chart').ChartInput;
  title: string;
  profileId: string;
  instruction: string;
  sourceName?: string;
  sourceContent?: string;
  referenceImages?: WorkImage[];
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
  toolRunIds: string[];
  artifactIds: string[];
  resumedFromTaskId?: string;
  resumeFromNodeId?: string;
}

export interface ToolRun {
  workflowNodeId?: string;
  finishReason?: import('@/services/modelStream').FinishReason;
  id: string;
  taskId: string;
  tool: 'agent.capability' | 'model.complete' | 'workflow.condition' | 'workflow.input_image' | 'workflow.input_document' | 'workflow.input_table' | 'workflow.build_presentation' | 'workflow.export_file' | 'workflow.function' | 'workflow.trigger' | 'workflow.loop-iteration' | 'document.edit' | 'document.restore' | 'document.export-docx' | 'document.export-pptx' | 'document.export-xlsx' | 'document.export-xls' | 'chart.check' | 'chart.render' | 'model.tools' | `office.${import('@/officeTasks/toolProtocol').OfficeToolName}`;
  /** Ordered plan from a successful office model round, including calls not yet started. */
  officeCalls?: import('@/officeTasks/toolProtocol').ToolCall[];
  officeReusedFrom?: string;
  searchAttempted?: boolean;
  callId?: string;
  arguments?: string;
  result?: string;
  sourceArtifactId?: string;
  previousArtifactId?: string;
  outputArtifactId?: string;
  outputSha256?: string;
  outputName?: string;
  converterVersion?: string;
  warnings?: string[];
  status: TaskStatus;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface WorkArtifact {
  finishReason?: import('@/services/modelStream').FinishReason;
  id: string;
  taskId: string;
  kind: 'markdown' | 'svg';
  version: number;
  parentArtifactId?: string;
  restoredFromArtifactId?: string;
  name: string;
  mimeType: 'text/markdown' | 'image/svg+xml';
  content: string;
  sha256: string;
  createdAt: string;
}

export type ProjectKind = 'document' | 'web' | 'chart' | 'slides' | 'chat' | 'template';
export type TemplateFormat = 'docx' | 'pptx' | 'xlsx';
export interface OfficeOriginal { format: TemplateFormat; name: string; source: string; bytes: number }
export interface EditorProject { id: string; kind: ProjectKind; template?: OfficeOriginal; title: string; updatedAt: string; content: string; images: WorkImage[] }
export interface VaultData {
  editorProjects?: EditorProject[];
  imageDraft?: import('@/officeTasks/composition').ImageStudioDraft | null;
  imageTasks?: import('@/officeTasks/composition').ImageStudioTask[];
  capabilities?: import('@/agents/capabilities').CapabilityResource[];
  pptxDraft?: import('@/officeTasks/pptxDesign').PptxDesignDeck | null;
  agents?: import('@/agents/definition').AgentDefinition[];
  workflows?: import('@/workflows/definition').WorkflowDefinition[];
  workflowDraft?: import('@/workflows/definition').WorkflowDefinition | null;
  workflowSchedules?: import('@/workflows/schedule').WorkflowSchedule[];
  fileEditDraft?: import('@/fileOrganizer/textEdit').FileEditDraft | null;
  fileEditVersions?: import('@/fileOrganizer/textEdit').FileEditVersion[];
  personalDrafts?: import('@/personal/itemDraft').PersonalDraft[];
  reminderLinks?: import('@/personal/reminderLinks').ReminderLink[];
  reminderDrafts?: import('@/personal/reminderDraft').ReminderDraft[];
  reminderTemplates?: import('@/personal/reminderDraft').ReminderTemplate[];
  organizerRuns?: import('@/fileOrganizer/history').OrganizerRun[];
  personalItems?: import('@/personal/items').PersonalItem[];
  profiles: (Omit<ModelProfile, "hasKey"> & { apiKey: string })[];
  conversations: WorkConversation[];
  taskRuns?: TaskRun[];
  toolRuns?: ToolRun[];
  artifacts?: WorkArtifact[];
  referenceDocuments?: StoredReferenceDocument[];
}

export interface StoredReferenceDocument {
  id: string;
  name: string;
  content: string;
  location?: ReferenceLocation;
  /** Only the local encrypted vault and explicit file download read this field. */
  original?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferenceLocation { kind: 'page' | 'slide'; starts: number[] }

export interface LocalDocument {
  name: string;
  content: string;
  location?: ReferenceLocation;
  file?: File;
  warnings?: string[];
  snapshot?: { id: string; updatedAt: string };
  selection?: { start: number; end: number };
}
