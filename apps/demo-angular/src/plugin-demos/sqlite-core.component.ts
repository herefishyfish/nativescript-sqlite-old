import { Component, NgZone, NO_ERRORS_SCHEMA } from '@angular/core';
import { DemoSharedSqlite } from '@demo/shared';

@Component({
  selector: 'demo-sqlite',
  standalone: true,
  templateUrl: 'sqlite-core.component.html',
  schemas: [NO_ERRORS_SCHEMA],
})
export class SqliteCoreComponent {
  demo = new DemoSharedSqlite();

  constructor(private _ngZone: NgZone) {}

  private run(fn: () => Promise<void>) {
    this._ngZone.runOutsideAngular(() => fn().catch((e) => console.error('[SqliteCoreComponent]', e?.message ?? e)));
  }

  testAll() {
    this.run(() => this.demo.testAll());
  }
  testBasicCRUD() {
    this.run(() => this.demo.testBasicCRUD());
  }
  testTypeRoundtrip() {
    this.run(() => this.demo.testTypeRoundtrip());
  }
  testSelectArray() {
    this.run(() => this.demo.testSelectArray());
  }
  testSyncAPI() {
    this.run(() => this.demo.testSyncAPI());
  }
  testReadTransaction() {
    this.run(() => this.demo.testReadTransaction());
  }
  testSavepoint() {
    this.run(() => this.demo.testSavepoint());
  }
  testRuntimeInfo() {
    this.run(() => this.demo.testRuntimeInfo());
  }
  testLowLevelTransactions() {
    this.run(() => this.demo.testLowLevelTransactions());
  }
  testErrorHandling() {
    this.run(() => this.demo.testErrorHandling());
  }
  testPreparedStatements() {
    this.run(() => this.demo.testPreparedStatements());
  }
  testConcurrency() {
    this.run(() => this.demo.testConcurrency());
  }
  testBench() {
    this.run(() => this.demo.testBench());
  }
}
