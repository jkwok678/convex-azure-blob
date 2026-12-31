import { cronJobs } from "convex/server";
import { internal } from "./_generated/api.js";

const crons = cronJobs();

// Only needed with Entra ID. An interval also runs as soon as it is deployed.
crons.interval(
  "refresh Azure credentials",
  { hours: 24 },
  internal.example.refreshAzureCredentials,
);

export default crons;
