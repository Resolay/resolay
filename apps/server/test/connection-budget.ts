export const connectionsPerTestPool = 10;
const fullSizePoolsPerWorker = 3;
export const connectionsPerWorker =
  fullSizePoolsPerWorker * connectionsPerTestPool;

export const clusterSetupConnections = 1;
export const superuserReservedConnections = 3;
const clusterConnectionHeadroom = 10;

export function clusterMaxConnections(workers: number): number {
  return (
    workers * connectionsPerWorker +
    clusterSetupConnections +
    superuserReservedConnections +
    clusterConnectionHeadroom
  );
}
