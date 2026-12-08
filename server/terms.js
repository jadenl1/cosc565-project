import { ObjectId } from 'mongodb';

export const normalize = (value) => value.trim().toLowerCase();

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build deduplicated search prefixes for a term name and its aliases.
 */
export function buildSearchPrefixes(name, aliases = []) {
  const prefixes = new Set();
  for (const raw of [name, ...aliases]) {
    const normalized = normalize(raw);
    for (let i = 1; i <= normalized.length; i++) {
      prefixes.add(normalized.slice(0, i));
    }
  }
  return [...prefixes];
}

export async function initializeTerms(collection) {
  await collection.createIndex({ searchKey: 1 }, { unique: true });
  await collection.createIndex({ searchPrefixes: 1, searchKey: 1 });
}

export function createTermRepository(collection) {
  return {
    async findById(id) {
      if (!/^[a-f0-9]{24}$/i.test(id)) return null;
      const term = await collection.findOne(
        { _id: new ObjectId(id) },
        {
          projection: {
            name: 1,
            aliases: 1,
            definition: 1,
            relatedTerms: 1,
            references: 1,
            origin: 1,
          },
        },
      );
      if (!term) return null;
      const ids = (Array.isArray(term.relatedTerms) ? term.relatedTerms : [])
        .filter(
          (value) =>
            /^[a-f0-9]{24}$/i.test(String(value)) &&
            String(value).toLowerCase() !== String(term._id),
        )
        .map((value) => new ObjectId(String(value)));
      term.relatedTerms = ids.length
        ? await collection
            .find(
              { _id: { $in: ids } },
              {
                projection: { name: 1 },
              },
            )
            .sort({ name: 1 })
            .toArray()
        : [];
      term.aliases = Array.isArray(term.aliases) ? term.aliases : [];
      term.references = (Array.isArray(term.references) ? term.references : [])
        .filter((reference) => {
          try {
            return ['http:', 'https:'].includes(new URL(reference?.url).protocol);
          } catch {
            return false;
          }
        })
        .map(({ title, url }) => ({
          title: typeof title === 'string' && title.trim() ? title : url,
          url,
        }));
      return term;
    },
    async search(query, limit, offset = 0) {
      return collection
        .find(
          { searchPrefixes: normalize(query) },
          {
            projection: { name: 1, aliases: 1, definition: 1 },
          },
        )
        .sort({ searchKey: 1 })
        .skip(offset)
        .limit(limit)
        .toArray();
    },
    async findExact(query) {
      const key = normalize(query);
      if (!key) return null;
      const match = await collection.findOne(
        {
          $or: [
            { searchKey: key },
            { aliases: { $regex: `^${escapeRegex(key)}$`, $options: 'i' } },
          ],
        },
        { projection: { _id: 1 } },
      );
      return match ? this.findById(String(match._id)) : null;
    },
    async createGenerated({ name, aliases = [], definition }) {
      const searchKey = normalize(name);
      const searchPrefixes = buildSearchPrefixes(name, aliases);
      const now = new Date();
      try {
        const result = await collection.insertOne({
          name: name.trim(),
          aliases,
          definition: definition.trim(),
          searchKey,
          searchPrefixes,
          relatedTerms: [],
          references: [],
          origin: 'ai-generated',
          createdAt: now,
          updatedAt: now,
        });
        return { term: await this.findById(String(result.insertedId)), created: true };
      } catch (error) {
        if (error?.code === 11000) {
          const existing = await this.findExact(name);
          if (existing) return { term: existing, created: false };
        }
        throw error;
      }
    },
  };
}
