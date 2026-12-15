export interface ImageGenerationJob {
  jobId: string;
  stockIdeaId: string;
  name: string;
  imagePrompt: string;
  attemptCount: number;
}
