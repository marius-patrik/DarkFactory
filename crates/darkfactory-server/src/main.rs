//! Axum adapter: serves the OpenAPI document and the canonical
//! operations to the DockFlow server. Unported operations return a
//! named 501 refusal, never a silent stub success.

use axum::{
    extract::Path,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use darkfactory_core::{operation, NotPorted, OPERATIONS};
use serde_json::{json, Value};

fn openapi_document() -> Value {
    let paths: serde_json::Map<String, Value> = OPERATIONS
        .iter()
        .map(|op| {
            (
                format!("/operations/{}", op.id),
                json!({ "post": { "operationId": op.id, "summary": op.summary } }),
            )
        })
        .collect();
    json!({
        "openapi": "3.1.0",
        "info": { "title": "DarkFactory", "version": "0.1.0" },
        "paths": paths,
    })
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn openapi() -> Json<Value> {
    Json(openapi_document())
}

async fn operations() -> Json<Value> {
    Json(json!({ "operations": OPERATIONS }))
}

async fn call(Path(id): Path<String>) -> (StatusCode, Json<Value>) {
    match operation(&id) {
        Some(op) => (
            StatusCode::NOT_IMPLEMENTED,
            Json(serde_json::to_value(NotPorted::new(op)).unwrap()),
        ),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "unknown_operation", "operation": id })),
        ),
    }
}

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/health", get(health))
        .route("/openapi.json", get(openapi))
        .route("/operations", get(operations))
        .route("/operations/{id}", post(call));
    let addr = std::env::var("DARKFACTORY_ADDR").unwrap_or_else(|_| "127.0.0.1:4317".to_string());
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    println!("darkfactory-server listening on {addr}");
    axum::serve(listener, app).await.unwrap();
}
