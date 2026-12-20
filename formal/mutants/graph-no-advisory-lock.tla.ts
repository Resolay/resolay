import { graphOptions } from "../graph.tla.ts";

graphOptions.lockBlockingGraph = false;

export {
  blockingGraphAcyclic,
  checkLink,
  chooseGraph,
  commitLink,
  linkRefusalsMatchGraph,
  parentGraphAcyclic,
  requestLink,
  topologicalOrderCoversTasks,
} from "../graph.tla.ts";
