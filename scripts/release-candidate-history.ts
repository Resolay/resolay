type AttemptJob = {
  name: string;
  conclusion?: string | null;
  steps?: { name: string; conclusion: string | null }[];
};

const buildStepName = "Build and push the release candidate by digest";

export async function requireNoEarlierImagePush(
  currentAttempt: number,
  listJobs: (attempt: number) => Promise<AttemptJob[]>,
) {
  for (let attempt = 1; attempt < currentAttempt; attempt++) {
    let built: boolean;
    try {
      const jobs = await listJobs(attempt);
      built = jobs.some((job) => {
        if (job.name !== "publish") return false;
        if (!job.steps && job.conclusion !== "skipped") {
          throw new Error("Missing publish job steps");
        }
        return job.steps?.some(
          (step) =>
            step.name === buildStepName && step.conclusion === "success",
        );
      });
    } catch (cause) {
      throw new Error(
        `Could not read release job history for attempt ${attempt}. Release the next patch version.`,
        { cause },
      );
    }
    if (built) {
      throw new Error(
        `Attempt ${attempt} pushed an image and its candidate record is unavailable. Release the next patch version.`,
      );
    }
  }
}
