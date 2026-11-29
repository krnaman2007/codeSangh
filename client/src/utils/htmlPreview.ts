function normalizePosixSegments(segments: string[]): string[] | null {
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null; // Traverses outside project root
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out;
}

/**
 * Resolves a relative asset reference (`href`/`src`) from `baseFilePath` inside the workspace.
 * Returns null for external URLs (`http:`, `https:`, `data:`, `//`), hashes, or paths escaping project root.
 */
export function resolveProjectAssetPath(baseFilePath: string, rawRef: string): string | null {
  const cleaned = rawRef.trim().split('#')[0]?.split('?')[0] ?? '';
  if (
    !cleaned ||
    /^(https?:|data:|blob:|javascript:|mailto:|\/\/)/i.test(cleaned)
  ) {
    return null;
  }

  const baseParts = baseFilePath.replace(/^\/+/, '').split('/').filter(Boolean);
  const baseDir = baseParts.slice(0, Math.max(0, baseParts.length - 1));
  const combined = cleaned.startsWith('/')
    ? cleaned.slice(1).split('/')
    : [...baseDir, ...cleaned.split('/')];

  const resolved = normalizePosixSegments(combined);
  if (!resolved || resolved.length === 0) return null;
  return resolved.join('/');
}

/**
 * Extracts all relative asset paths referenced by `<link>`, `<script>`, and `<img src="*.svg">` tags in HTML.
 */
export function extractHtmlAssetRefs(html: string, baseFilePath: string): string[] {
  const refs = new Set<string>();
  const attrRegex = /<(?:link|script|img)\b[^>]*?\b(?:href|src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(html)) !== null) {
    const resolved = resolveProjectAssetPath(baseFilePath, match[1]);
    if (resolved) refs.add(resolved);
  }
  return Array.from(refs);
}

/**
 * Inlines linked workspace CSS stylesheets, JS scripts, and SVG images directly into
 * a self-contained HTML `srcDoc` so `<iframe sandbox="allow-scripts">` previews render
 * multi-file web projects safely without `allow-same-origin`.
 */
export function buildSandboxedHtmlSrcDoc(
  html: string,
  baseFilePath: string,
  projectFilesByPath: Record<string, string | undefined>
): { srcDoc: string; inlinedCount: number } {
  let inlinedCount = 0;

  let processed = html.replace(
    /<link\b[^>]*?\brel\s*=\s*["']?stylesheet["']?[^>]*>/gi,
    (fullTag) => {
      const hrefMatch = fullTag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (!hrefMatch) return fullTag;
      const assetPath = resolveProjectAssetPath(baseFilePath, hrefMatch[1]);
      if (!assetPath) return fullTag;
      const content = projectFilesByPath[assetPath];
      if (typeof content !== 'string') return fullTag;
      inlinedCount++;
      const safeCss = content.replace(/<\/style/gi, '<\\/style');
      return `<style data-devsync-asset="${assetPath}">\n${safeCss}\n</style>`;
    }
  );

  processed = processed.replace(
    /<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi,
    (fullTag, before, srcVal, after) => {
      const assetPath = resolveProjectAssetPath(baseFilePath, srcVal);
      if (!assetPath) return fullTag;
      const content = projectFilesByPath[assetPath];
      if (typeof content !== 'string') return fullTag;
      inlinedCount++;
      const safeJs = content.replace(/<\/script/gi, '<\\/script');
      const attrs = `${before}${after}`.trim();
      return `<script${attrs ? ` ${attrs}` : ''} data-devsync-asset="${assetPath}">\n${safeJs}\n</script>`;
    }
  );

  processed = processed.replace(
    /<img\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi,
    (fullTag, before, srcVal, after) => {
      const assetPath = resolveProjectAssetPath(baseFilePath, srcVal);
      if (!assetPath || !assetPath.toLowerCase().endsWith('.svg')) return fullTag;
      const content = projectFilesByPath[assetPath];
      if (typeof content !== 'string') return fullTag;
      inlinedCount++;
      const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`;
      return `<img${before}src="${dataUri}"${after}>`;
    }
  );

  return { srcDoc: processed, inlinedCount };
}
