export const aiConfig = {
  // Managed-backend-only override (e.g. a local/self-hosted deployment
  // or a mock upstream in tests). Chat models are NOT configured here:
  // they are resolved per-request from the allowlist in lib/ai/models.ts.
  baseURL: process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1",
};
