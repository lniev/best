import { Inject, Injectable } from '@nestjs/common';
import {
  cloudAttachmentSchema,
  resourceCatalogSchema,
  type CloudAttachment,
  type CloudCatalogRevision,
  type CloudCatalogWrite,
  type CloudFileRef,
  type CloudPageRef,
  type CloudPageWrite,
  type CloudSpaceState,
  type ResourceCatalog,
} from '@best/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ErrorCode } from '@best/contracts';
import { CloudFileService } from './cloud-file.service.js';

const MAX_CATALOG_BYTES = 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOUD_REF_PATTERN =
  /^cloud:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const PAGE_REF_PATTERN =
  /^page:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function emptyCatalog(): ResourceCatalog {
  return {
    spaces: [],
    rules: [],
    stars: [],
    recent: [],
    threads: {},
  };
}

function invalidParams(): BusinessException {
  return new BusinessException(ErrorCode.INVALID_PARAMS);
}

function conflict(): BusinessException {
  return new BusinessException(ErrorCode.CONFLICT);
}

function isCloudRef(value: string): boolean {
  return CLOUD_REF_PATTERN.test(value);
}

function isPageRef(value: string): boolean {
  return PAGE_REF_PATTERN.test(value);
}

function isCloudOrPageRef(value: string): boolean {
  return isCloudRef(value) || isPageRef(value);
}

function validateCatalog(input: ResourceCatalog): ResourceCatalog {
  const parsed = resourceCatalogSchema.safeParse(input);
  if (!parsed.success) {
    throw invalidParams();
  }
  const catalog = parsed.data;

  for (const space of catalog.spaces) {
    if (!UUID_PATTERN.test(space.id)) {
      throw invalidParams();
    }
    for (const id of space.ids) {
      if (!isCloudOrPageRef(id)) {
        throw invalidParams();
      }
    }
  }

  for (const rule of catalog.rules) {
    if (!UUID_PATTERN.test(rule.id)) {
      throw invalidParams();
    }
    if (rule.source !== '' && rule.source !== 'cloud') {
      throw invalidParams();
    }
  }

  for (const id of catalog.stars) {
    if (!isCloudOrPageRef(id)) {
      throw invalidParams();
    }
  }

  for (const id of catalog.recent) {
    if (!isCloudOrPageRef(id)) {
      throw invalidParams();
    }
  }

  for (const key of Object.keys(catalog.threads)) {
    if (!isCloudOrPageRef(key)) {
      throw invalidParams();
    }
  }

  const serialized = JSON.stringify(catalog);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CATALOG_BYTES) {
    throw invalidParams();
  }

  return catalog;
}

@Injectable()
export class CloudSpaceService {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(CloudFileService) private readonly files: CloudFileService,
  ) {}

  async get(userId: number): Promise<CloudSpaceState> {
    const [catalogRow, pageRows] = await Promise.all([
      this.db.cloudResourceCatalog.findUnique({ where: { userId } }),
      this.db.cloudResourcePage.findMany({
        where: { userId },
        orderBy: { id: 'asc' },
        select: { id: true, fileId: true, revision: true },
      }),
    ]);

    if (!catalogRow) {
      return {
        catalog: emptyCatalog(),
        revision: 0,
        pages: pageRows.map((page) => ({
          id: page.id,
          fileId: page.fileId,
          revision: page.revision,
        })),
      };
    }

    const parsed = resourceCatalogSchema.safeParse(catalogRow.catalog);
    if (!parsed.success) {
      throw invalidParams();
    }

    return {
      catalog: parsed.data,
      revision: catalogRow.revision,
      pages: pageRows.map((page) => ({
        id: page.id,
        fileId: page.fileId,
        revision: page.revision,
      })),
    };
  }

  async catalog(
    userId: number,
    input: CloudCatalogWrite,
  ): Promise<CloudCatalogRevision> {
    const catalog = validateCatalog(input.catalog);
    const expectedRevision = input.revision;

    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw invalidParams();
    }

    if (expectedRevision === 0) {
      const created = await this.db.cloudResourceCatalog.createMany({
        data: [
          {
            userId,
            revision: 1,
            catalog,
          },
        ],
        skipDuplicates: true,
      });

      if (created.count === 0) {
        throw conflict();
      }

      return { revision: 1 };
    }

    const updated = await this.db.cloudResourceCatalog.updateMany({
      where: { userId, revision: expectedRevision },
      data: {
        catalog,
        revision: expectedRevision + 1,
      },
    });

    if (updated.count === 0) {
      throw conflict();
    }

    return { revision: expectedRevision + 1 };
  }

  async savePage(userId: number, input: CloudPageWrite): Promise<CloudPageRef> {
    if (!UUID_PATTERN.test(input.id)) {
      throw invalidParams();
    }

    if (!Number.isInteger(input.revision) || input.revision < 0) {
      throw invalidParams();
    }

    const attachment = cloudAttachmentSchema.safeParse(input.attachment);
    if (!attachment.success) {
      throw invalidParams();
    }

    if (attachment.data.kind !== 'text') {
      throw invalidParams();
    }

    const fileName = attachment.data.name ?? '';
    if (!fileName.toLowerCase().endsWith('.md')) {
      throw invalidParams();
    }

    return this.db.$transaction(async (tx) => {
      const [fileId] = await this.files.save(
        tx,
        userId,
        [attachment.data],
        'generated',
      );

      if (!fileId) {
        throw invalidParams();
      }

      if (input.revision === 0) {
        const created = await tx.cloudResourcePage.createMany({
          data: [
            {
              userId,
              id: input.id,
              revision: 1,
              fileId,
            },
          ],
          skipDuplicates: true,
        });

        if (created.count === 0) {
          throw conflict();
        }

        return { id: input.id, fileId, revision: 1 };
      }

      const updated = await tx.cloudResourcePage.updateMany({
        where: {
          userId,
          id: input.id,
          revision: input.revision,
        },
        data: {
          fileId,
          revision: input.revision + 1,
        },
      });

      if (updated.count === 0) {
        throw conflict();
      }

      return { id: input.id, fileId, revision: input.revision + 1 };
    });
  }

  async upload(
    userId: number,
    attachment: CloudAttachment,
  ): Promise<CloudFileRef> {
    const parsed = cloudAttachmentSchema.safeParse(attachment);
    if (!parsed.success) {
      throw invalidParams();
    }

    return this.db.$transaction(async (tx) => {
      const [fileId] = await this.files.save(
        tx,
        userId,
        [parsed.data],
        'uploaded',
      );

      if (!fileId) {
        throw invalidParams();
      }

      return { fileId };
    });
  }
}
