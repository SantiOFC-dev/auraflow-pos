#!/usr/bin/env node
const esbuild = require("esbuild");
const path = require("path");
const fs = require("fs");

const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "public", "dist");
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

try {
  esbuild.buildSync({
    entryPoints: [path.join(rootDir, "public", "app.js")],
    outfile: path.join(distDir, "bundle.js"),
    loader: { ".js": "jsx" },
    minify: true,
    bundle: false,
    sourcemap: false,
    target: ["es2020"]
  });
  console.log("⚡ AuraFlow POS build exitoso: public/dist/bundle.js generado.");
} catch (err) {
  console.error("❌ Error durante la compilación de AuraFlow POS:", err);
  process.exit(1);
}
