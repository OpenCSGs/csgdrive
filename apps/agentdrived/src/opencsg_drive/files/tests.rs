use super::*;
use axum::routing::get;
use reqwest::Client;
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
};

#[tokio::test]
async fn shared_file_preview_and_conditional_edits() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let writes = Arc::new(AtomicUsize::new(0));
    let written = writes.clone();
    let drive = Arc::new(Drive {
        endpoints: BTreeMap::from([(address.clone(), address.clone())]),
        http: Client::new(),
    });
    let app = routes().with_state(drive)
        .route("/opencsg/v1/getinfo", get(|Query(input): Query<BTreeMap<String,String>>| async move {
            let user = &input["user_id"];
            let grants = if user == "bob" { vec![] } else {
                vec![json!({"share_id":"1","grantee_user_id":user,"owner_user_id":"bob","bucket":"bob",
                    "type":"directory","path":"notes/","permission":"r"}),
                    json!({"share_id":"2","grantee_user_id":user,"owner_user_id":"bob","bucket":"bob",
                    "type":"file","path":"notes/day.txt","permission":if user=="alice" {"rw"} else {"r"}})]
            };
            Json(json!({"user_id":user,"bucket":user,"received_shares":grants,"sent_shares":[],
                "credentials":{"access_key_id":"test-access","secret_access_key":"test-secret"}}))
        }))
        .route("/bob/notes/day.txt", get(|| async {
            ([(header::ETAG,"\"v1\""),(header::CONTENT_TYPE,"text/plain"),(header::LAST_MODIFIED,"Fri, 10 Apr 2026 00:00:00 GMT")],"hello")
        }).put(move |headers: HeaderMap, body: Bytes| async move {
            assert_eq!(headers[header::IF_MATCH],"\"v1\"");
            assert_eq!(headers[header::CONTENT_TYPE],"text/plain");
            assert_eq!(body.as_ref(), b"edited");
            written.fetch_add(1,Ordering::SeqCst);
            ([(header::ETAG,"\"v2\"")], "")
        }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let api = format!("{address}/api/opencsg-drive/file");
    let http = Client::new();
    let params = |user: &str, path: &str| json!({"address":address,"user_id":user,"bucket":"bob","path":path});

    for (user, writable) in [("bob", "true"), ("alice", "true"), ("carol", "false")] {
        let response = http
            .post(&api)
            .json(&params(user, "notes/day.txt"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-file-writable"], writable);
        assert_eq!(response.headers()[header::ETAG], "\"v1\"");
        assert_eq!(response.text().await.unwrap(), "hello");
    }
    for (user, path, etag, status) in [
        (
            "alice",
            "notes-other/day.txt",
            "\"v1\"",
            StatusCode::FORBIDDEN,
        ),
        (
            "bob",
            "opencsg_config.json",
            "\"v1\"",
            StatusCode::BAD_REQUEST,
        ),
        (
            "alice",
            "notes/day.txt.bak",
            "\"v1\"",
            StatusCode::FORBIDDEN,
        ),
        ("carol", "notes/day.txt", "\"v1\"", StatusCode::FORBIDDEN),
        ("alice", "notes/day.txt", "\"old\"", StatusCode::CONFLICT),
        ("alice", "notes/day.txt", "\"v1\"", StatusCode::NO_CONTENT),
    ] {
        let response = http
            .put(&api)
            .query(&params(user, path))
            .header(header::IF_MATCH, etag)
            .body("edited")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), status, "{user} {path}");
    }
    assert_eq!(writes.load(Ordering::SeqCst), 1);
    server.abort();
}
