import { createContext } from 'react';

// Only phone indexes opt in. Other lists keep their own selection controls.
export const IndexSelection = createContext<boolean | null>(null);
