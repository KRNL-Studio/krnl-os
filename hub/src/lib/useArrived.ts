import { useDeferredValue } from 'react';

/**
 * What has loaded. React draws a query's answer in one go, and a full page of rows then holds everything else up.
 * The first time there is an answer this hands it over in a render React can pause, so a slow machine keeps moving.
 * What changes after that shows at once.
 */
export function useArrived<T>(data: T | undefined): T | undefined {
  const here = useDeferredValue(data !== undefined);
  return here ? data : undefined;
}
