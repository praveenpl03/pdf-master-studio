import { Routes } from '@angular/router';

import { LayeredEditor } from './layout/layered-editor/layered-editor';

export const routes: Routes = [

  { path: 'layered-editor', component: LayeredEditor },
  { path: '**', redirectTo: 'layered-editor' },
];
