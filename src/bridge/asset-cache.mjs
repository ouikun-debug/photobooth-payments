import fs from 'node:fs';
import path from 'node:path';

export function createAssetCache(cacheDir) {
  const resolvedDir = path.resolve(cacheDir);
  const configFile = path.join(resolvedDir, 'bootstrap.json');
  fs.mkdirSync(resolvedDir, { recursive: true });

  function readCachedBootstrap() {
    try {
      return JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function saveCachedBootstrap(data) {
    fs.writeFileSync(configFile, JSON.stringify(data));
  }

  function localAssetPath(remoteUrl) {
    const match = /^\/assets\/(branding|frames)\/([a-zA-Z0-9._-]+)$/.exec(String(remoteUrl || ''));
    if (!match) return null;
    const [, subDir, fileName] = match;
    const full = path.resolve(resolvedDir, subDir, fileName);
    if (!full.startsWith(resolvedDir + path.sep)) return null;
    return { subDir, fileName, full, localUrl: `/cached-assets/${subDir}/${fileName}` };
  }

  async function ensureAssetCached(remoteUrl, centralClient) {
    const info = localAssetPath(remoteUrl);
    if (!info) return remoteUrl || '';
    if (fs.existsSync(info.full)) return info.localUrl;
    try {
      const { buffer } = await centralClient.fetchBinary(remoteUrl);
      fs.mkdirSync(path.dirname(info.full), { recursive: true });
      fs.writeFileSync(info.full, buffer);
      return info.localUrl;
    } catch {
      return remoteUrl;
    }
  }

  async function localizeBootstrap(bootstrap, centralClient) {
    const cloned = structuredClone(bootstrap);
    if (cloned.config?.branding?.logoUrl) {
      cloned.config.branding.logoUrl = await ensureAssetCached(cloned.config.branding.logoUrl, centralClient);
    }
    if (cloned.config?.branding?.backgroundUrl) {
      cloned.config.branding.backgroundUrl = await ensureAssetCached(
        cloned.config.branding.backgroundUrl,
        centralClient,
      );
    }
    if (cloned.config?.promoPopup?.imageUrl) {
      cloned.config.promoPopup.imageUrl = await ensureAssetCached(
        cloned.config.promoPopup.imageUrl,
        centralClient,
      );
    }
    if (Array.isArray(cloned.frames)) {
      for (const frame of cloned.frames) {
        if (frame.overlayUrl) {
          frame.overlayUrl = await ensureAssetCached(frame.overlayUrl, centralClient);
        }
        if (frame.thumbnailUrl) {
          frame.thumbnailUrl = await ensureAssetCached(frame.thumbnailUrl, centralClient);
        }
      }
    }
    saveCachedBootstrap(cloned);
    return cloned;
  }

  function resolveServePath(subDir, fileName) {
    if (!['branding', 'frames'].includes(subDir)) return null;
    const safeName = path.basename(fileName);
    const full = path.resolve(resolvedDir, subDir, safeName);
    if (!full.startsWith(resolvedDir + path.sep)) return null;
    return full;
  }

  return {
    readCachedBootstrap,
    localizeBootstrap,
    resolveServePath,
  };
}
