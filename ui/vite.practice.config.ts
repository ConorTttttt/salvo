import { defineConfig, type Plugin } from 'vite';

/**
 * Puts the practice game in one HTML file, dist-practice/index.html, with its
 * script, styles and fonts inside. Game Hub shows it in a sandboxed frame.
 */
function oneFile(): Plugin {
  return {
    name: 'one-file',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const page = bundle['index.html'];
      if (page?.type !== 'asset') throw new Error('no page was built');
      let html = String(page.source)
        .replace('<html', '<html data-practice')
        .replace(/\s*<link rel="icon"[^>]*>/, '');
      for (const [name, file] of Object.entries(bundle)) {
        if (file === page) continue;
        const inline =
          file.type === 'chunk'
            ? `<script type="module">${file.code.replaceAll('</script', '<\\/script')}</script>`
            : `<style>${String(file.source)}</style>`;
        const tag = new RegExp(`<(script|link)[^>]*${name}"[^>]*>(</script>)?`);
        if (!tag.test(html)) throw new Error(`${name} is not used by the page`);
        // A function, so that "$&" in the code is not taken as a pattern.
        html = html.replace(tag, () => inline);
        delete bundle[name];
      }
      page.source = html;
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [oneFile()],
  build: {
    target: 'es2022',
    outDir: 'dist-practice',
    emptyOutDir: true,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    modulePreload: false,
  },
});
