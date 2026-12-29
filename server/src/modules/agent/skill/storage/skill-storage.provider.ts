export type SkillStorageScope = Readonly<{
  userId: number;
  skillId: string;
  version: number;
}>;

export type SkillStorageFile = Readonly<{ path: string; content: string }>;

export type SkillStorageManifest = Readonly<{
  schemaVersion: 1;
  attempt: string;
  files: readonly Readonly<{
    path: string;
    bytes: number;
    sha256: string;
    versionId?: string;
  }>[];
}>;

export type StagedSkill = Readonly<{
  manifest: SkillStorageManifest;
  /** Seal the attempt after its database transaction commits. */
  commit(): void;
  /** Only after a definite rollback. Never discard an uncertain commit. */
  discard(): Promise<void>;
}>;

export abstract class SkillStorageProvider {
  abstract stage(
    scope: SkillStorageScope,
    files: readonly SkillStorageFile[],
    signal?: AbortSignal,
  ): Promise<StagedSkill>;

  abstract read(
    scope: SkillStorageScope,
    manifest: unknown,
    path: string,
    signal?: AbortSignal,
  ): Promise<string>;
}

export type SkillStorageErrorCode =
  | 'invalid'
  | 'unconfigured'
  | 'unavailable'
  | 'missing'
  | 'integrity'
  | 'timeout'
  | 'cancelled';

export class SkillStorageError extends Error {
  constructor(readonly code: SkillStorageErrorCode) {
    super('Skill storage: ' + code);
  }
}
