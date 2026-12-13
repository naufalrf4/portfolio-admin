import { db } from '@/lib/db';
import { aboutMe } from '@/lib/db/schema';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import type { UpdateAboutInput } from '@/lib/validations/about.schema';
import { createId } from '@paralleldrive/cuid2';
import { getAboutMeRecord } from '@/lib/api/handlers/about-read.service';
import { normalizeAboutSkills } from '@/lib/about-skills';
import { normalizeStoredAssetValue } from '@/lib/services/storage';

type AboutInsert = typeof aboutMe.$inferInsert;

function sanitizeAssetValue(value?: string | null): string | null {
  return normalizeStoredAssetValue(value);
}

function normalizeExperienceItems(
  experience: UpdateAboutInput['experience']
): AboutInsert['experience'] {
  if (!experience) {
    return null;
  }

  return experience.map((item) => ({
    ...item,
    logoUrl: sanitizeAssetValue(item.logoUrl) ?? '',
    skills: item.skills?.map((skill) => skill.trim()).filter(Boolean) ?? [],
  }));
}

function normalizeFreelanceProfile(
  profile: UpdateAboutInput['freelanceProfile']
): AboutInsert['freelanceProfile'] {
  if (!profile) {
    return null;
  }

  const featurePricing = (profile.featurePricing ?? [])
    .map((item) => ({
      feature: item.feature.trim(),
      price: typeof item.price === 'number' && Number.isFinite(item.price) ? item.price : null,
      notes: item.notes?.trim() || '',
      relatedProjectSlugs:
        item.relatedProjectSlugs?.map((slug) => slug.trim()).filter(Boolean) ?? [],
    }))
    .filter((item) => item.feature);

  const projectReferences = (profile.projectReferences ?? [])
    .map((item) => ({
      slug: item.slug.trim(),
      title: item.title.trim(),
      notes: item.notes?.trim() || '',
    }))
    .filter((item) => item.slug && item.title);

  const normalized = {
    hourlyRate:
      typeof profile.hourlyRate === 'number' && Number.isFinite(profile.hourlyRate)
        ? profile.hourlyRate
        : null,
    currency: profile.currency?.trim().toUpperCase() || 'IDR',
    completedProjects:
      typeof profile.completedProjects === 'number' && Number.isFinite(profile.completedProjects)
        ? Math.max(0, Math.trunc(profile.completedProjects))
        : null,
    pricingNotes: profile.pricingNotes?.trim() || '',
    featurePricing,
    projectReferences,
  };

  const hasContent =
    normalized.hourlyRate !== null ||
    normalized.completedProjects !== null ||
    normalized.pricingNotes.length > 0 ||
    normalized.featurePricing.length > 0 ||
    normalized.projectReferences.length > 0;

  return hasContent ? normalized : null;
}

export class AboutService {
  async get() {
    const aboutMeData = await getAboutMeRecord();

    if (!aboutMeData) {
      return this.createDefault();
    }

    return aboutMeData;
  }

  async update(data: UpdateAboutInput) {
    return this.save(data, false);
  }

  private async save(data: UpdateAboutInput, createOnly: boolean) {
    return db.transaction(async (tx) => {
      // Serialize first writes too. An empty table has no row to lock yet.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('portfolio.about'))`);
      const [existing] = await tx.select().from(aboutMe).limit(1).for('update');
      if (existing && createOnly) return existing;
      const values = this.normalizePayload(data, existing?.id);
      const [saved] = existing
        ? await tx.update(aboutMe).set({
            ...values,
            updatedAt: sql`greatest(clock_timestamp(), ${aboutMe.updatedAt} + interval '1 millisecond')`,
          }).where(eq(aboutMe.id, existing.id)).returning()
        : await tx.insert(aboutMe).values(values).returning();
      await enqueueIntegrationEvent(tx, {
        kind: 'rag', type: 'about', sourceRevision: new Date(saved.updatedAt).toISOString(),
      }, `about:${saved.id}:${randomUUID()}`);
      return saved;
    });
  }

  private normalizePayload(data: UpdateAboutInput, id = createId()): AboutInsert {
    return {
      id,
      updatedAt: new Date().toISOString(),
      fullName: data.fullName,
      tagline: data.tagline ?? '',
      roles: data.roles,
      shortBio: data.shortBio ?? null,
      bio: data.bio ?? '',
      email: data.email,
      phone: data.phone ?? null,
      location: data.location ?? null,
      avatarUrl: sanitizeAssetValue(data.avatarUrl),
      resumeUrl: sanitizeAssetValue(data.resumeUrl),
      skills: normalizeAboutSkills(data.skills),
      experience: normalizeExperienceItems(data.experience),
      freelanceProfile: normalizeFreelanceProfile(data.freelanceProfile),
    };
  }

  private async createDefault() {
    return this.save({
      fullName: 'Full Name',
      tagline: 'Your Tagline',
      email: 'email@example.com',
      shortBio: '',
      bio: '',
      roles: [],
      skills: [],
      freelanceProfile: null,
    }, true);
  }
}

export const aboutService = new AboutService();
