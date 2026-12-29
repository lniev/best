import { z } from 'zod';

const id = z.uuidv4().lowercase();
const text = (max: number) => z.string().trim().min(1).max(max);
// Relative paths only; resolution, range and file authorization belong to Main.
const path = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      !/^[a-zA-Z]:/.test(value) &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) &&
      value.split('/').every((part) => !!part && part !== '.' && part !== '..'),
  );
const line = z.number().int().min(1);
const conceptId = z.string().regex(/^[0-9a-f]{64}$/);
const definition = z.strictObject({
  description: text(360),
  learningGoal: text(240),
  category: text(60),
  aliases: z.array(text(64)).max(8).optional(),
  parents: z.array(text(80)).max(3).optional(),
  prerequisites: z.array(text(80)).max(5).optional(),
  related: z.array(text(80)).max(5).optional(),
});
export type GuideConceptDefinition = z.infer<typeof definition>;
const match = z.enum(['new', 'exact', 'semantic', 'agent', 'manual', 'legacy']);
const conceptSource = z.strictObject({
  projectId: id,
  taskId: id,
  conversationId: id,
  guideId: id,
  step: z.int().min(0).max(7),
  name: text(120),
  title: text(120),
  path,
  line,
});
export type GuideConceptSource = z.infer<typeof conceptSource>;
// Defined before use so both schemas share one note definition.
const noteSchema = z.strictObject({
  line,
  endLine: line.optional(),
  title: text(120),
  body: text(1800),
  detail: text(1200).optional(),
});
const architectureEdgeSchema = z.strictObject({
  from: z.int().min(1).max(8),
  to: z.int().min(1).max(8),
  label: text(120),
  file: z.int().min(1).max(5),
  note: z.int().min(1).max(6),
  symbol: text(120).optional(),
  data: text(320).optional(),
  result: text(320).optional(),
});
const lessonSchema = z.strictObject({
  concept: text(64),
  explanation: text(600),
  basics: text(480).optional(),
  advanced: text(480).optional(),
  predict: text(250),
  answer: text(600),
  challenge: text(250),
  solution: text(600),
  file: z.int().min(1).max(5),
  note: z.int().min(1).max(6),
});
const architectureFlows = z
  .array(
    z.strictObject({
      title: text(120),
      steps: z.array(z.int().min(1).max(8)).min(2).max(16),
    }),
  )
  .min(1)
  .max(8);
const architectureInputSchema = z.strictObject({
  summary: text(1800),
  edges: z.array(architectureEdgeSchema).min(1).max(20),
  flows: architectureFlows,
});
const architectureSchema = z.strictObject({
  summary: text(1800),
  edges: architectureEdgeSchema.extend({ verified: z.boolean() }).array().min(1).max(20),
  flows: architectureFlows,
});
const analysisRef = z.strictObject({
  step: z.int().min(1).max(8),
  file: z.int().min(1).max(5),
});
const importSchema = z.strictObject({
  target: text(256),
  kind: z.enum(['import', 'export', 'dynamic', 'require', 'type']),
  line,
});
const analysisSourceSchema = analysisRef.extend({
  imports: z.array(importSchema).max(40),
  before: z
    .strictObject({
      source: z.enum(['turn', 'git']),
      imports: z.array(importSchema).max(40),
    })
    .optional(),
  partial: z.boolean().optional(),
});
const analysisEntitySchema = analysisRef.extend({
  name: text(120),
  line,
  fields: z
    .array(
      z.strictObject({
        name: text(120),
        type: text(120),
        primary: z.boolean().optional(),
        ref: z
          .strictObject({
            table: text(120),
            field: text(120),
          })
          .optional(),
      }),
    )
    .max(24),
});
// Host-only output analysis; never part of codeGuideInputSchema.
const codeGuideAnalysisSchema = z.strictObject({
  sources: z.array(analysisSourceSchema).max(20),
  entities: z.array(analysisEntitySchema).max(16),
  dbIssues: z.array(text(160)).max(8).optional(),
  incomplete: z.boolean().optional(),
});
// Host-only durable learning progress; shared by tab position and guide output.
const codeGuideProgressShape = {
  study: z.int().min(0).max(7).optional(),
  known: z.array(z.int().min(0).max(7)).max(8).optional(),
  revisit: z.array(z.int().min(0).max(7)).max(8).optional(),
  phase: z.enum(['predict', 'explain', 'apply']).optional(),
  practiceDone: z.boolean().optional(),
};
export const codeGuideProgressSchema = z.strictObject(codeGuideProgressShape);
export type CodeGuideProgress = z.infer<typeof codeGuideProgressSchema>;
export const guideGradeSchema = z.enum(['again', 'hard', 'good', 'easy']);
export type GuideGrade = z.infer<typeof guideGradeSchema>;
const timestamp = z.number().int();
export const guideReviewSchema = z.strictObject({
  step: z.int().min(0).max(7),
  grade: guideGradeSchema,
  due: timestamp,
  last_review: timestamp,
  stability: z.number(),
  difficulty: z.number(),
  elapsed_days: z.number(),
  scheduled_days: z.number(),
  learning_steps: z.int(),
  reps: z.int(),
  lapses: z.int(),
  state: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
});
export type GuideReview = z.infer<typeof guideReviewSchema>;
export const guideSettingsSchema = z.strictObject({
  auto: z.enum(['off', 'new', 'all']),
  depth: z.enum(['adaptive', 'intro', 'standard', 'deep']),
});
export type GuideSettings = z.infer<typeof guideSettingsSchema>;
export const guideTopicSchema = z.strictObject({
  projectId: id,
  conversationId: id,
  taskId: id,
  guideId: id,
  step: z.int().min(0).max(7),
  concept: text(120),
  title: text(120),
  status: z.enum(['new', 'learning', 'known', 'review']),
  due: timestamp.optional(),
  reviewedAt: timestamp.optional(),
  grade: guideGradeSchema.optional(),
  reps: z.int().nonnegative(),
  occurrences: z.int().nonnegative(),
  path,
  line,
  automatic: z.boolean(),
  updatedAt: timestamp,
  conceptId: conceptId.optional(),
  definition: definition.optional(),
  match: match.optional(),
  separateFrom: z.array(conceptId).max(32).optional(),
  sources: z.array(conceptSource).max(24000).optional(),
});
export type GuideTopic = z.infer<typeof guideTopicSchema>;
export const guideLearningRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('overview'), projectId: id }),
  z.strictObject({
    op: z.literal('settings'),
    projectId: id,
    settings: guideSettingsSchema,
  }),
  z.strictObject({
    op: z.literal('rate'),
    projectId: id,
    conversationId: id,
    taskId: id,
    guideId: id,
    step: z.int().min(0).max(7),
    grade: guideGradeSchema,
    expectedReview: z.number().int().nonnegative(),
  }),
  z.strictObject({
    op: z.literal('merge'),
    projectId: id,
    from: conceptId,
    into: conceptId,
    fromCount: z.int().min(1).max(24000),
    intoCount: z.int().min(1).max(24000),
  }),
  z.strictObject({
    op: z.literal('split'),
    projectId: id,
    conceptId,
    guideId: id,
    taskId: id,
    conversationId: id,
    step: z.int().min(0).max(7),
    name: text(120),
    count: z.int().min(2).max(24000),
  }),
]);
export type GuideLearningRequest = z.infer<typeof guideLearningRequestSchema>;
export const guideOverviewSchema = z.strictObject({
  settings: guideSettingsSchema,
  topics: z.array(guideTopicSchema).max(24000),
  total: z.int().nonnegative(),
  due: z.int().nonnegative(),
});
export type GuideOverview = z.infer<typeof guideOverviewSchema>;
// Only the authorized reader receives the full guide. List entries stay metadata-only.
const guideSummary = text(600).optional();
// Must remain a plain strictObject so MCP can derive its JSON schema.
export const codeGuideInputSchema = z.strictObject({
  title: text(120),
  summary: guideSummary,
  steps: z
    .array(
      z.strictObject({
        title: text(120),
        summary: text(1200),
        files: z
          .array(
            z.strictObject({
              path,
              fromLine: line,
              toLine: line,
              notes: z.array(noteSchema).min(1).max(6),
            }),
          )
          .min(1)
          .max(5),
        lesson: lessonSchema.optional(),
        definition: definition.optional(),
      }),
    )
    .min(1)
    .max(8),
  architecture: architectureInputSchema.optional(),
});
export type CodeGuideInput = z.infer<typeof codeGuideInputSchema>;

const code = z.string().max(196608);
const fileSchema = z.strictObject({
  path,
  startLine: line,
  code,
  before: z
    .strictObject({
      startLine: line,
      code,
      source: z.enum(['turn', 'git']),
    })
    .optional(),
  notes: z.array(noteSchema).min(1).max(6),
});
export const codeGuideSchema = z.strictObject({
  id,
  title: text(120),
  summary: guideSummary,
  steps: z
    .array(
      z.strictObject({
        title: text(120),
        summary: text(1200),
        files: z.array(fileSchema).min(1).max(5),
        lesson: lessonSchema.optional(),
        definition: definition.optional(),
        // Host-only: old records fall back to masteryKey(lesson.concept ?? step.title).
        conceptId: conceptId.optional(),
        match: match.optional(),
        separateFrom: z.array(conceptId).max(32).optional(),
        canonical: text(120).optional(),
      }),
    )
    .min(1)
    .max(8),
  architecture: architectureSchema.optional(),
  analysis: codeGuideAnalysisSchema.optional(),
  progress: codeGuideProgressSchema.optional(),
  automatic: z.boolean().optional(),
  reviews: z.array(guideReviewSchema).max(8).optional(),
  initialView: z.enum(['sequence', 'data', 'er', 'dependencies', 'changes', 'learn']).optional(),
});
export type CodeGuide = z.infer<typeof codeGuideSchema>;

export const codeGuidePositionSchema = z.strictObject({
  step: z.number().int().min(0).max(7),
  file: z.number().int().min(0).max(4),
  note: z.number().int().min(0).max(5),
  mode: z.enum(['diff', 'before', 'after']),
  view: z
    .enum([
      'graph',
      'flow',
      'source',
      'sequence',
      'data',
      'er',
      'dependencies',
      'changes',
      'learn',
    ])
    .optional(),
  zoom: z.number().min(0.4).max(2).optional(),
  panX: z.number().min(-20000).max(20000).optional(),
  panY: z.number().min(-20000).max(20000).optional(),
  viewportWidth: z.number().positive().max(30000).optional(),
  viewportHeight: z.number().positive().max(30000).optional(),
  flow: z.int().min(0).max(7).optional(),
  annotations: z.enum(['open', 'closed', 'hidden']).optional(),
  folded: z.array(z.int().min(0).max(5)).max(6).optional(),
  hop: z.int().min(0).max(14).optional(),
  entity: z.int().min(0).max(15).optional(),
  dependency: z.int().min(0).max(19).optional(),
  line: z.int().min(1).optional(),
  depth: z.enum(['intro', 'standard', 'deep']).optional(),
  teach: z.boolean().optional(),
  ...codeGuideProgressShape,
});
export type CodeGuidePosition = z.infer<typeof codeGuidePositionSchema>;

export const codeGuideSummarySchema = z.strictObject({
  id,
  title: text(120),
  steps: z.number().int().min(1).max(8),
  files: z.number().int().min(1).max(40),
  automatic: z.boolean().optional(),
});
export type CodeGuideSummary = z.infer<typeof codeGuideSummarySchema>;

export const codeGuideRequestSchema = z.strictObject({
  projectId: id,
  conversationId: id,
  taskId: id,
  guideId: id,
});
export type CodeGuideRequest = z.infer<typeof codeGuideRequestSchema>;

export const guideDecisionSchema = z.strictObject({
  token: text(64),
  relation: z.enum(['same', 'related', 'different']),
});
export const guideDecisionsSchema = z.strictObject({
  decisions: z.array(guideDecisionSchema).min(1).max(8),
});
export type GuideDecisions = z.infer<typeof guideDecisionsSchema>;
export const codeGuideToolSchema = codeGuideInputSchema
  .partial()
  .extend(guideDecisionsSchema.partial().shape);
