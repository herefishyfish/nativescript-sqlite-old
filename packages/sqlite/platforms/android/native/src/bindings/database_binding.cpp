#include "database_binding.h"
#include "../common/sqlite_connection.h"
#include "../async/android_dispatcher.h"
#include "../runtime/v8/v8_runtime_adapter.h"
#include "../runtime/v8/v8_helpers.h"

#include <memory>

namespace NSCSQLite {
namespace DatabaseBinding {

// Helper to extract DBInstance from v8::External
struct DBInstance {
    std::unique_ptr<SQLiteConnection> db;      // async connection — FULLMUTEX, shared with workers
    std::unique_ptr<SQLiteConnection> syncDb;  // sync-only connection — NOMUTEX, JS thread only
    std::unique_ptr<AndroidDispatcher> dispatcher;
    std::unique_ptr<V8RuntimeAdapter> adapter;
    v8::Isolate* isolate;
};

static DBInstance* GetInstance(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto ext = args.This()->GetInternalField(0).As<v8::External>();
    return static_cast<DBInstance*>(ext->Value());
}

static ParamList ParseParams(v8::Isolate* isolate, v8::Local<v8::Value> val) {
    ParamList result;
    if (val.IsEmpty() || !val->IsArray()) return result;
    
    auto ctx = isolate->GetCurrentContext();
    auto arr = val.As<v8::Array>();
    uint32_t len = arr->Length();
    
    for (uint32_t i = 0; i < len; ++i) {
        auto item = arr->Get(ctx, i).ToLocalChecked();
        BoundParam p;
        
        if (item->IsInt32()) {
            p.type = ColumnType::Integer;
            p.intValue = item->Int32Value(ctx).ToChecked();
        } else if (item->IsNumber()) {
            p.type = ColumnType::Float;
            p.doubleValue = item->NumberValue(ctx).ToChecked();
        } else if (item->IsString()) {
            p.type = ColumnType::Text;
            p.textValue = V8Helpers::FromV8String(isolate, item);
        } else if (item->IsArrayBuffer()) {
            p.type = ColumnType::Blob;
            p.blobValue = V8Helpers::FromV8ArrayBuffer(isolate, item.As<v8::ArrayBuffer>());
        } else if (item->IsBoolean()) {
            p.type = ColumnType::Integer;
            p.intValue = item->BooleanValue(isolate) ? 1 : 0;
        } else {
            p.type = ColumnType::Null;
        }
        
        result.push_back(std::move(p));
    }
    
    return result;
}

// ── V8 Callbacks ────────────────────────────────────────────────────────────

static void Open(const v8::FunctionCallbackInfo<v8::Value>& args) {
    v8::Isolate* isolate = args.GetIsolate();
    auto ctx = isolate->GetCurrentContext();

    if (args.Length() < 1 || !args[0]->IsString()) {
        isolate->ThrowException(v8::Exception::TypeError(V8Helpers::ToV8String(isolate, "Expected path string as first argument")));
        return;
    }

    OpenOptions opts;
    opts.path = V8Helpers::FromV8String(isolate, args[0]);

    if (args.Length() > 1 && args[1]->IsObject()) {
        auto optionsObj = args[1].As<v8::Object>();
        auto readOnlyVal = optionsObj->Get(ctx, V8Helpers::ToV8String(isolate, "readOnly")).ToLocalChecked();
        if (readOnlyVal->IsBoolean()) opts.readOnly = readOnlyVal->BooleanValue(isolate);

        auto poolSizeVal = optionsObj->Get(ctx, V8Helpers::ToV8String(isolate, "poolSize")).ToLocalChecked();
        if (poolSizeVal->IsInt32()) opts.poolSize = poolSizeVal->Int32Value(ctx).ToChecked();

        auto busyTimeoutVal = optionsObj->Get(ctx, V8Helpers::ToV8String(isolate, "busyTimeout")).ToLocalChecked();
        if (busyTimeoutVal->IsInt32()) opts.busyTimeoutMs = busyTimeoutVal->Int32Value(ctx).ToChecked();

        auto encKeyVal = optionsObj->Get(ctx, V8Helpers::ToV8String(isolate, "encryptionKey")).ToLocalChecked();
        if (encKeyVal->IsString()) opts.encryptionKey = V8Helpers::FromV8String(isolate, encKeyVal);
    }

    auto instance = std::make_unique<DBInstance>();
    instance->isolate = isolate;
    instance->adapter = std::make_unique<V8RuntimeAdapter>(isolate);
    instance->dispatcher = std::make_unique<AndroidDispatcher>(opts.poolSize);
    instance->dispatcher->attachToRuntimeThread(isolate);
    
    instance->db = std::make_unique<SQLiteConnection>(opts);

    if (!instance->db->isOpen()) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, instance->db->lastError())));
        return;
    }

    // Second connection for sync operations — NOMUTEX (only ever touched by the JS thread).
    // Also enables the per-connection statement cache, avoiding sqlite3_prepare_v2 on every call.
    // NOTE: mixing sync transactions with async writes will span two connections and break
    //       transaction atomicity. Pure sync or pure async transactions work correctly.
    OpenOptions syncOpts = opts;
    syncOpts.noMutex = true;
    instance->syncDb = std::make_unique<SQLiteConnection>(syncOpts);
    if (!instance->syncDb->isOpen()) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, instance->syncDb->lastError())));
        return;
    }

    auto ext = v8::External::New(isolate, instance.release());
    args.This()->SetInternalField(0, ext);
}

static void Close(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    // Resolve as a promise
    auto resolver = V8Helpers::NewResolver(args.GetIsolate());
    args.GetReturnValue().Set(resolver->GetPromise());
    auto* persistentResolver = new v8::Persistent<v8::Promise::Resolver>(args.GetIsolate(), resolver);

    // syncDb is JS-thread-only; close it immediately before the async worker closes db.
    if (instance->syncDb) instance->syncDb->close();

    instance->dispatcher->dispatch(
        [instance]() {
            if (instance->db) instance->db->close();
        },
        [instance, persistentResolver]() {
            instance->adapter->resolveVoid(persistentResolver);
        }
    );
}

static void Execute(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    auto* persistentResolver = new v8::Persistent<v8::Promise::Resolver>(isolate, resolver);

    // Run in background
    instance->dispatcher->dispatch(
        [instance, sql, params = std::move(params), persistentResolver]() mutable {
            QueryResult res = instance->db->execute(sql, params);
            instance->adapter->resolveVoid(persistentResolver); // execute only resolves void
        },
        [instance, persistentResolver]() {
            // resolution handled by adapter internally (could be refactored but passing the persistent resolver works)
        }
    );
}

// More methods to be added here following the same pattern...

static void Select(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    auto* persistentResolver = new v8::Persistent<v8::Promise::Resolver>(isolate, resolver);

    instance->dispatcher->dispatch(
        [instance, sql, params = std::move(params), persistentResolver]() mutable {
            QueryResult res = instance->db->execute(sql, params);
            if (res.success) {
                // Must do resolution on runtime thread. So we need to pass `res` back.
            }
        },
        [](){}
    );
}

// To make passing the result back easier, we use the lambda captures correctly:
// We actually need the completion callback to receive the QueryResult.

// Let's create a macro or helper for the async dispatch.
// The completion lambda must capture the result.

template <typename F1, typename F2>
void DispatchAsync(DBInstance* instance, v8::Isolate* isolate, v8::Local<v8::Promise::Resolver> resolver, F1 work, F2 completion) {
    auto* persistentResolver = new v8::Persistent<v8::Promise::Resolver>(isolate, resolver);
    
    // We need to store the result somewhere that both lambdas can access it.
    auto resultPtr = std::make_shared<QueryResult>();
    
    instance->dispatcher->dispatch(
        [work, resultPtr]() {
            *resultPtr = work();
        },
        [instance, persistentResolver, completion, resultPtr]() {
            if (resultPtr->success) {
                completion(instance, persistentResolver, *resultPtr);
            } else {
                instance->adapter->reject(persistentResolver, resultPtr->error, resultPtr->errorCode);
            }
        }
    );
}

static void AsyncExecute(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->execute(sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveVoid(resolverCtx);
        }
    );
}

static void AsyncSelect(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->executeJson(sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithRows(resolverCtx, res);
        }
    );
}

static void AsyncSelectArray(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->executeArrayJson(sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithArrayResult(resolverCtx, res);
        }
    );
}

static void AsyncGet(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->executeGetJson(sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithFirstRow(resolverCtx, res);
        }
    );
}

static void AsyncGetArray(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->executeGetArrayJson(sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithFirstArrayRow(resolverCtx, res);
        }
    );
}

// ── Sync Methods ─────────────────────────────────────────────────────────────

static void SyncExecute(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    QueryResult res = instance->syncDb->execute(sql, params);
    if (!res.success) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, res.error)));
        return;
    }

    instance->adapter->returnVoid((void*)&args);
}

static void SyncSelect(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    QueryResult res = instance->syncDb->execute(sql, params);
    if (!res.success) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, res.error)));
        return;
    }

    instance->adapter->returnRows((void*)&args, res);
}

static void SyncSelectArray(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    QueryResult res = instance->syncDb->execute(sql, params);
    if (!res.success) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, res.error)));
        return;
    }

    instance->adapter->returnArrayResult((void*)&args, res);
}

static void SyncGet(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    QueryResult res = instance->syncDb->executeGet(sql, params);
    if (!res.success) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, res.error)));
        return;
    }

    instance->adapter->returnFirstRow((void*)&args, res);
}

static void SyncGetArray(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    std::string sql = V8Helpers::FromV8String(isolate, args[0]);
    ParamList params = ParseParams(isolate, args[1]);

    QueryResult res = instance->syncDb->executeGet(sql, params);
    if (!res.success) {
        isolate->ThrowException(v8::Exception::Error(V8Helpers::ToV8String(isolate, res.error)));
        return;
    }

    instance->adapter->returnFirstArrayRow((void*)&args, res);
}

// ── Prepared Statements ──────────────────────────────────────────────────────

static void Prepare(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    std::string sql = V8Helpers::FromV8String(isolate, args[0]);

    DispatchAsync(instance, isolate, resolver,
        [instance, sql]() -> QueryResult {
            uint32_t stmtId = instance->db->prepareStatement(sql);
            QueryResult res;
            if (stmtId > 0) {
                res.success = true;
                res.insertId = stmtId; // reuse insertId for handle id
            } else {
                res.success = false;
                res.error = instance->db->lastError();
                res.errorCode = instance->db->lastCode();
            }
            return res;
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithId(resolverCtx, static_cast<uint32_t>(res.insertId));
        }
    );
}

static void StepStatement(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t stmtId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();
    ParamList params = ParseParams(isolate, args[1]);
    
    // We need a mode argument: 0=execute, 1=select, 2=selectArray, 3=get, 4=getArray
    int mode = args.Length() > 2 ? args[2]->Int32Value(isolate->GetCurrentContext()).ToChecked() : 0;

    DispatchAsync(instance, isolate, resolver,
        [instance, stmtId, params = std::move(params), mode]() -> QueryResult {
            if (mode == 0) return instance->db->stepStatement(stmtId, params);
            if (mode == 1) return instance->db->stepStatementJson(stmtId, params, false);
            if (mode == 2) return instance->db->stepStatementArrayJson(stmtId, params, false);
            if (mode == 3) return instance->db->stepStatementJson(stmtId, params, true);
            if (mode == 4) return instance->db->stepStatementArrayJson(stmtId, params, true);
            return instance->db->stepStatement(stmtId, params);
        },
        [mode](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            if (mode == 0) instance->adapter->resolveVoid(resolverCtx);
            else if (mode == 1) instance->adapter->resolveWithRows(resolverCtx, res);
            else if (mode == 2) instance->adapter->resolveWithArrayResult(resolverCtx, res);
            else if (mode == 3) instance->adapter->resolveWithFirstRow(resolverCtx, res);
            else if (mode == 4) instance->adapter->resolveWithFirstArrayRow(resolverCtx, res);
        }
    );
}

static void FinalizeStatement(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t stmtId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();

    DispatchAsync(instance, isolate, resolver,
        [instance, stmtId]() -> QueryResult {
            instance->db->finalizeStatement(stmtId);
            QueryResult res;
            res.success = true;
            return res;
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveVoid(resolverCtx);
        }
    );
}

// ── Transactions ─────────────────────────────────────────────────────────────

static void BeginTransaction(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    TxBehavior behavior = TxBehavior::Deferred;
    if (args.Length() > 0 && args[0]->IsString()) {
        std::string b = V8Helpers::FromV8String(isolate, args[0]);
        if (b == "immediate") behavior = TxBehavior::Immediate;
        else if (b == "exclusive") behavior = TxBehavior::Exclusive;
    }

    DispatchAsync(instance, isolate, resolver,
        [instance, behavior]() -> QueryResult {
            uint32_t txId = instance->db->beginTransaction(behavior);
            QueryResult res;
            if (txId > 0) {
                res.success = true;
                res.insertId = txId;
            } else {
                res.success = false;
                res.error = instance->db->lastError();
                res.errorCode = instance->db->lastCode();
            }
            return res;
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveWithId(resolverCtx, static_cast<uint32_t>(res.insertId));
        }
    );
}

static void CommitTransaction(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t txId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();

    DispatchAsync(instance, isolate, resolver,
        [instance, txId]() -> QueryResult {
            instance->db->commitTransaction(txId);
            QueryResult res;
            res.success = true; // Error handling simplified for now
            return res;
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveVoid(resolverCtx);
        }
    );
}

static void RollbackTransaction(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t txId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();

    DispatchAsync(instance, isolate, resolver,
        [instance, txId]() -> QueryResult {
            instance->db->rollbackTransaction(txId);
            QueryResult res;
            res.success = true;
            return res;
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveVoid(resolverCtx);
        }
    );
}

static void ExecuteInTransaction(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t txId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();
    std::string sql = V8Helpers::FromV8String(isolate, args[1]);
    ParamList params = ParseParams(isolate, args[2]);

    DispatchAsync(instance, isolate, resolver,
        [instance, txId, sql, params = std::move(params)]() -> QueryResult {
            return instance->db->executeInTransaction(txId, sql, params);
        },
        [](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            instance->adapter->resolveVoid(resolverCtx);
        }
    );
}

static void SelectInTransaction(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto resolver = V8Helpers::NewResolver(isolate);
    args.GetReturnValue().Set(resolver->GetPromise());

    uint32_t txId = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();
    std::string sql = V8Helpers::FromV8String(isolate, args[1]);
    ParamList params = ParseParams(isolate, args[2]);
    
    // Mode: 1=select, 2=selectArray
    int mode = args.Length() > 3 ? args[3]->Int32Value(isolate->GetCurrentContext()).ToChecked() : 1;

    DispatchAsync(instance, isolate, resolver,
        [instance, txId, sql, params = std::move(params), mode]() -> QueryResult {
            if (mode == 2) return instance->db->selectInTransactionArrayJson(txId, sql, params);
            return instance->db->selectInTransactionJson(txId, sql, params);
        },
        [mode](DBInstance* instance, void* resolverCtx, const QueryResult& res) {
            if (mode == 1) instance->adapter->resolveWithRows(resolverCtx, res);
            else if (mode == 2) instance->adapter->resolveWithArrayResult(resolverCtx, res);
        }
    );
}

static void GetRuntimeInfo(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* instance = GetInstance(args);
    if (!instance) return;

    auto isolate = args.GetIsolate();
    auto ctx = isolate->GetCurrentContext();
    auto info = instance->db->getRuntimeInfo();

    // Return synchronously — no DB I/O involved, no need for a Promise.
    // (resolveWithRuntimeInfo acquires v8::Locker and must not be called
    //  from a V8 callback that already holds the lock.)
    auto obj = v8::Object::New(isolate);
    V8Helpers::SetProp(isolate, ctx, obj, "version",  V8Helpers::ToV8String(isolate, info.version));
    V8Helpers::SetProp(isolate, ctx, obj, "sourceId", V8Helpers::ToV8String(isolate, info.sourceId));

    auto arr = v8::Array::New(isolate, static_cast<int>(info.compileOptions.size()));
    for (size_t i = 0; i < info.compileOptions.size(); ++i) {
        arr->Set(ctx, static_cast<uint32_t>(i),
                 V8Helpers::ToV8String(isolate, info.compileOptions[i])).Check();
    }
    V8Helpers::SetProp(isolate, ctx, obj, "compileOptions", arr);

    args.GetReturnValue().Set(obj);
}

// ── Initialization ───────────────────────────────────────────────────────────

void Init(v8::Isolate* isolate) {
    v8::HandleScope handle_scope(isolate);
    auto ctx = isolate->GetCurrentContext();
    auto global = ctx->Global();

    // Create the constructor template
    auto ctorTmpl = v8::FunctionTemplate::New(isolate, Open);
    ctorTmpl->InstanceTemplate()->SetInternalFieldCount(1);
    ctorTmpl->SetClassName(V8Helpers::ToV8String(isolate, "NSCSQLite"));

    auto proto = ctorTmpl->PrototypeTemplate();

    // Bind methods
    proto->Set(isolate, "close", v8::FunctionTemplate::New(isolate, Close));
    proto->Set(isolate, "execute", v8::FunctionTemplate::New(isolate, AsyncExecute));
    proto->Set(isolate, "select", v8::FunctionTemplate::New(isolate, AsyncSelect));
    proto->Set(isolate, "selectArray", v8::FunctionTemplate::New(isolate, AsyncSelectArray));
    proto->Set(isolate, "get", v8::FunctionTemplate::New(isolate, AsyncGet));
    proto->Set(isolate, "getArray", v8::FunctionTemplate::New(isolate, AsyncGetArray));

    proto->Set(isolate, "executeSync", v8::FunctionTemplate::New(isolate, SyncExecute));
    proto->Set(isolate, "selectSync", v8::FunctionTemplate::New(isolate, SyncSelect));
    proto->Set(isolate, "selectArraySync", v8::FunctionTemplate::New(isolate, SyncSelectArray));
    proto->Set(isolate, "getSync", v8::FunctionTemplate::New(isolate, SyncGet));
    proto->Set(isolate, "getArraySync", v8::FunctionTemplate::New(isolate, SyncGetArray));

    proto->Set(isolate, "prepare", v8::FunctionTemplate::New(isolate, Prepare));
    proto->Set(isolate, "stepStatement", v8::FunctionTemplate::New(isolate, StepStatement));
    proto->Set(isolate, "finalizeStatement", v8::FunctionTemplate::New(isolate, FinalizeStatement));

    proto->Set(isolate, "beginTransaction", v8::FunctionTemplate::New(isolate, BeginTransaction));
    proto->Set(isolate, "commitTransaction", v8::FunctionTemplate::New(isolate, CommitTransaction));
    proto->Set(isolate, "rollbackTransaction", v8::FunctionTemplate::New(isolate, RollbackTransaction));
    proto->Set(isolate, "executeInTransaction", v8::FunctionTemplate::New(isolate, ExecuteInTransaction));
    proto->Set(isolate, "selectInTransaction", v8::FunctionTemplate::New(isolate, SelectInTransaction));

    proto->Set(isolate, "getRuntimeInfo", v8::FunctionTemplate::New(isolate, GetRuntimeInfo));

    auto ctor = ctorTmpl->GetFunction(ctx).ToLocalChecked();
    global->Set(ctx, V8Helpers::ToV8String(isolate, "NSCSQLite"), ctor).Check();
}

} // namespace DatabaseBinding
} // namespace NSCSQLite
