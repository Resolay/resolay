export const connectionsPerTestPool = 10;
const fullSizePoolsPerWorker = 3;
export const connectionsPerWorker =
  fullSizePoolsPerWorker * connectionsPerTestPool;

export const clusterSetupConnections = 1;
export const backendControlConnectionsPerWorker = 1;
export const superuserReservedConnections = 3;
const clusterConnectionHeadroom = 10;

export function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

export function clusterMaxConnections(workers: number): number {
  return positiveSafeInteger(
    positiveSafeInteger(workers, "Test worker count") *
      (connectionsPerWorker + backendControlConnectionsPerWorker) +
      clusterSetupConnections +
      superuserReservedConnections +
      clusterConnectionHeadroom,
    "Test cluster connection limit",
  );
}
