/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  // API proxying is handled at RUNTIME by src/app/api/[...path]/route.ts
  // so INTERNAL_API_URL (e.g. http://backend:5000 in Docker) is never baked at build time.
};

module.exports = nextConfig;
