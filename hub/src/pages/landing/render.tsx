import { renderToString } from 'react-dom/server';
import { Landing } from '../Landing';

/** The page as HTML, for the build to put into home.html (scripts/homePage.ts). */
export const render = () => renderToString(<Landing />);
