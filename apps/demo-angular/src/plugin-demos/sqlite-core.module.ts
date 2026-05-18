import { NgModule, NO_ERRORS_SCHEMA } from '@angular/core';
import { NativeScriptCommonModule, NativeScriptRouterModule } from '@nativescript/angular';

@NgModule({
  imports: [NativeScriptCommonModule, NativeScriptRouterModule.forChild([{ path: '', loadComponent: () => import('./sqlite-core.component').then((m) => m.SqliteCoreComponent) }])],
  schemas: [NO_ERRORS_SCHEMA],
})
export class SqliteCoreModule {}
