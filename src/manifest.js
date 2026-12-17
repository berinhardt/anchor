import fs from 'node:fs';
import { sha256Hex } from './repository.js';

export class ManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ManifestError';
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

export function loadManifest(manifestPath, repository) {
  let rawText;
  try {
    rawText = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    throw new ManifestError(`cannot read manifest ${manifestPath}: ${error.message}`);
  }

  let rawManifest;
  try {
    rawManifest = JSON.parse(rawText);
  } catch (error) {
    throw new ManifestError(`manifest ${manifestPath} is not valid JSON: ${error.message}`);
  }

  if (!isPlainObject(rawManifest)) {
    throw new ManifestError('manifest must be a JSON object keyed by command');
  }

  const commands = [];
  for (const command of Object.keys(rawManifest)) {
    if (!isNonEmptyString(command)) {
      throw new ManifestError('manifest command must be a non-empty string');
    }
    const rawReplacementMap = rawManifest[command];
    if (!isPlainObject(rawReplacementMap)) {
      throw new ManifestError(
        `manifest entry for ${JSON.stringify(command)} must be a replacement-map object`,
      );
    }

    const canonicalByStorage = new Map();
    const storageByCanonicalKey = new Map();
    const originalKeyByCanonical = new Map();
    const canonicalEntries = [];

    for (const key of Object.keys(rawReplacementMap)) {
      if (!isNonEmptyString(key)) {
        throw new ManifestError(
          `replacement key for ${JSON.stringify(command)} must be a non-empty string`,
        );
      }
      const dependencies = rawReplacementMap[key];
      if (!Array.isArray(dependencies)) {
        throw new ManifestError(
          `replacement map for ${JSON.stringify(command)} key ${JSON.stringify(key)} must map to an array`,
        );
      }

      const canonicalKey = repository.canonicalize(key);
      if (storageByCanonicalKey.has(canonicalKey)) {
        const previous = originalKeyByCanonical.get(canonicalKey);
        throw new ManifestError(
          `replacement key collision for ${JSON.stringify(command)}: ` +
            `${JSON.stringify(previous)} and ${JSON.stringify(key)} resolve to the same path`,
        );
      }
      const keyStorage = repository.toStorage(canonicalKey);
      storageByCanonicalKey.set(canonicalKey, keyStorage);
      originalKeyByCanonical.set(canonicalKey, key);

      const dependencyEntries = new Map();
      for (const dependency of dependencies) {
        if (!isNonEmptyString(dependency)) {
          throw new ManifestError(
            `dependencies for ${JSON.stringify(command)} key ${JSON.stringify(key)} must be non-empty strings`,
          );
        }
        const canonicalDependency = repository.canonicalize(dependency);
        const dependencyStorage = repository.toStorage(canonicalDependency);
        dependencyEntries.set(dependencyStorage, canonicalDependency);
      }

      canonicalEntries.push({
        keyStorage,
        canonicalKey,
        dependencies: [...dependencyEntries.keys()].sort(),
      });
    }

    canonicalEntries.sort((left, right) =>
      left.keyStorage < right.keyStorage ? -1 : left.keyStorage > right.keyStorage ? 1 : 0,
    );

    const canonicalMap = {};
    const declaredStorageToAbsolute = new Map();
    const suppressedPaths = [];
    for (const entry of canonicalEntries) {
      canonicalMap[entry.keyStorage] = entry.dependencies;
      suppressedPaths.push(entry.canonicalKey);
      for (const dependencyStorage of entry.dependencies) {
        const canonicalDependency = repository.fromStorage(dependencyStorage);
        declaredStorageToAbsolute.set(dependencyStorage, canonicalDependency);
      }
    }

    const declaredDependencies = [...declaredStorageToAbsolute.keys()]
      .sort()
      .map((storage) => ({
        storage,
        absolute: declaredStorageToAbsolute.get(storage),
      }));

    const replacementMapHash = sha256Hex(JSON.stringify(canonicalMap));

    commands.push({
      command,
      replacementMap: canonicalMap,
      replacementMapHash,
      declaredDependencies,
      suppressedPaths,
    });
  }

  return { manifestPath, commands };
}
