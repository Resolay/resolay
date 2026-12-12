import {
  type QueryKey,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

export function useInvalidatingWrite<Input, Output>(
  stale: readonly QueryKey[],
  write: (input: Input) => Promise<Output>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    gcTime: 0,
    onSuccess: () =>
      Promise.all(
        stale.map((queryKey) =>
          queryClient.invalidateQueries({ queryKey, exact: true }),
        ),
      ),
  });
}
