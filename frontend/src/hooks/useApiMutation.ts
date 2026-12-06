import { useMutation, type UseMutationResult } from '@tanstack/react-query';
import { useErrors } from './useErrors';

/** A mutation whose failures go to the ErrorBanner with plain-language text. */
export function useApiMutation<TVars, TResult>(
  title: string,
  fn: (vars: TVars) => Promise<TResult>,
  onSuccess?: (result: TResult, vars: TVars) => void,
): UseMutationResult<TResult, Error, TVars> {
  const { report } = useErrors();
  return useMutation<TResult, Error, TVars>({
    mutationFn: fn,
    onSuccess,
    onError: (err) => report(err, title),
  });
}
