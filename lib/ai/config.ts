export const aiConfig = {
  baseURL: process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1",
  model: process.env.NVIDIA_MODEL_ID || "nvidia/nemotron-3.5-super-vl-120b-a12b",
};
