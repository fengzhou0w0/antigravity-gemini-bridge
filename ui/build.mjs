import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const templatePath = path.join(__dirname, 'template.html');
const appPath = path.join(__dirname, 'app.js');
const distDir = path.join(__dirname, 'dist');
const outPath = path.join(distDir, 'panel.html');

fs.mkdirSync(distDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [appPath],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  write: false,
});

const jsCode = built.outputFiles[0].text;
const template = fs.readFileSync(templatePath, 'utf8');
const html = template.replace('<!--INLINE_SCRIPT-->', () => jsCode.replace(/<\/script/gi, '<\\/script'));
fs.writeFileSync(outPath, html, 'utf8');
console.log(`[ui:build] wrote ${outPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
