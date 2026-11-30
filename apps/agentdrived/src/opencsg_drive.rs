//! OpenCSG Drive management calls and S3 listings for the local dashboard.
mod files;

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use object_store::{
    aws::{AmazonS3, AmazonS3Builder, S3ConditionalPut},
    list::{PaginatedListOptions, PaginatedListStore},
};
use reqwest::{Client, Method, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LOCAL_IAM: &str = "http://127.0.0.1:19851";
const LOCAL_S3: &str = "http://127.0.0.1:19855";

#[derive(Clone)]
struct Drive {
    endpoints: BTreeMap<String, String>,
    http: Client,
}

type Failure = (StatusCode, Json<Value>);
fn failure(status: StatusCode, message: &str) -> Failure {
    (status, Json(json!({"error":{"message":message}})))
}
fn endpoint(input: &str) -> Option<String> {
    let url = Url::parse(input.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.as_str().trim_end_matches('/').to_owned())
}

pub(super) fn routes() -> agentdrive_model::Result<Router> {
    let pairs: BTreeMap<String, String> = match std::env::var("AGENTDRIVE_OPENCSG_ENDPOINTS") {
        Ok(raw) => serde_json::from_str(&raw).map_err(|_| {
            agentdrive_model::Error::invalid("invalid AGENTDRIVE_OPENCSG_ENDPOINTS JSON")
        })?,
        Err(_) => BTreeMap::from([
            (LOCAL_IAM.into(), LOCAL_S3.into()),
            ("http://localhost:19851".into(), LOCAL_S3.into()),
        ]),
    };
    let mut endpoints = BTreeMap::new();
    for (iam, s3) in pairs {
        let parse = |value: &str| {
            endpoint(value)
                .ok_or_else(|| agentdrive_model::Error::invalid("invalid OpenCSG endpoint URL"))
        };
        endpoints.insert(parse(&iam)?, parse(&s3)?);
    }
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| agentdrive_model::Error::invalid("cannot initialize OpenCSG HTTP client"))?;
    Ok(Router::new()
        .route("/api/opencsg-drive/browse", post(browse))
        .merge(files::routes())
        .route("/api/opencsg-drive/share", post(share))
        .route("/api/opencsg-drive/revoke", post(revoke))
        .with_state(Arc::new(Drive { endpoints, http })))
}

#[derive(Deserialize)]
struct Connection {
    address: String,
    user_id: String,
}
struct Target<'a> {
    iam: String,
    s3: &'a str,
    user: &'a str,
    http: &'a Client,
}

impl Drive {
    fn target<'a>(&'a self, c: &'a Connection) -> Result<Target<'a>, Failure> {
        let address = endpoint(&c.address)
            .ok_or_else(|| failure(StatusCode::BAD_REQUEST, "请输入完整的 IAM 服务地址"))?;
        let iam = address
            .strip_suffix("/opencsg/v1/getinfo")
            .or_else(|| address.strip_suffix("/opencsg/v1"))
            .unwrap_or(&address);
        let s3 = self.endpoints.get(iam).ok_or_else(|| {
            failure(
                StatusCode::BAD_REQUEST,
                "此 IAM 地址尚未配置对应的 S3 地址，请检查 AGENTDRIVE_OPENCSG_ENDPOINTS。",
            )
        })?;
        Ok(Target {
            iam: iam.into(),
            s3,
            user: &c.user_id,
            http: &self.http,
        })
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Permission {
    R,
    Rw,
}
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    File,
    Directory,
}

#[derive(Deserialize, Serialize)]
struct Share {
    share_id: String,
    owner_user_id: String,
    grantee_user_id: String,
    bucket: String,
    #[serde(rename = "type")]
    kind: Kind,
    path: String,
    permission: Permission,
}
#[derive(Deserialize)]
struct Keys {
    access_key_id: String,
    secret_access_key: String,
}
#[derive(Deserialize)]
struct Info {
    user_id: String,
    bucket: String,
    received_shares: Vec<Share>,
    sent_shares: Vec<Share>,
    credentials: Option<Keys>,
}

impl Target<'_> {
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Response, Failure> {
        let mut req = self
            .http
            .request(method, format!("{}/opencsg/v1/{path}", self.iam));
        if let Some(body) = body {
            req = req.json(&body);
        }
        let res = req.send().await.map_err(|_| {
            failure(
                StatusCode::BAD_GATEWAY,
                "无法连接 VersityGW IAM，请检查地址和隧道。",
            )
        })?;
        if !res.status().is_success() {
            let status = res.status();
            let message = res
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| v.get("error")?.as_str().map(String::from))
                .unwrap_or_else(|| format!("IAM HTTP {status}"));
            return Err(failure(
                if status.is_client_error() {
                    status
                } else {
                    StatusCode::BAD_GATEWAY
                },
                &message,
            ));
        }
        Ok(res)
    }
    fn store(&self, info: &Info, bucket: &str) -> Result<AmazonS3, Failure> {
        let keys = info
            .credentials
            .as_ref()
            .ok_or_else(|| failure(StatusCode::BAD_GATEWAY, "IAM 未返回 S3 凭据"))?;
        AmazonS3Builder::new()
            .with_endpoint(self.s3)
            .with_region("us-east-1")
            .with_bucket_name(bucket)
            .with_access_key_id(&keys.access_key_id)
            .with_secret_access_key(&keys.secret_access_key)
            .with_conditional_put(S3ConditionalPut::ETagMatch)
            .with_allow_http(self.s3.starts_with("http://"))
            .build()
            .map_err(|_| failure(StatusCode::BAD_GATEWAY, "无法初始化 S3 客户端"))
    }

    async fn info(&self, keys: bool) -> Result<Info, Failure> {
        let info: Info = self
            .request(
                Method::POST,
                "getinfo",
                Some(json!({"user_id":self.user,"include_credentials":keys})),
            )
            .await?
            .json()
            .await
            .map_err(|_| failure(StatusCode::BAD_GATEWAY, "getinfo 响应格式无效"))?;
        if info.user_id != self.user || info.bucket != self.user {
            return Err(failure(
                StatusCode::BAD_GATEWAY,
                "getinfo 返回的用户或个人桶不匹配",
            ));
        }
        Ok(info)
    }
}
#[derive(Deserialize)]
struct Browse {
    #[serde(flatten)]
    connection: Connection,
    bucket: Option<String>,
    #[serde(default)]
    prefix: String,
    cursor: Option<String>,
}
async fn browse(
    State(drive): State<Arc<Drive>>,
    Json(input): Json<Browse>,
) -> Result<Json<Value>, Failure> {
    let target = drive.target(&input.connection)?;
    let info = target.info(true).await?;
    let bucket = input.bucket.as_deref().unwrap_or(&info.bucket);
    let own = bucket == info.bucket;
    let allowed = info.received_shares.iter().filter(|s| {
        s.bucket == bucket && s.kind == Kind::Directory && input.prefix.starts_with(&s.path)
    });
    let writable = own || allowed.clone().any(|s| s.permission == Permission::Rw);
    if !own && allowed.count() == 0 {
        return Err(failure(StatusCode::FORBIDDEN, "此目录没有分享给当前用户"));
    }
    if !input.prefix.is_empty() && !input.prefix.ends_with('/') {
        return Err(failure(StatusCode::BAD_REQUEST, "目录路径必须以 / 结尾"));
    }
    let store = target.store(&info, bucket)?;
    let page = store
        .list_paginated(
            Some(&input.prefix),
            PaginatedListOptions {
                delimiter: Some("/".into()),
                max_keys: Some(200),
                page_token: input.cursor,
                ..Default::default()
            },
        )
        .await
        .map_err(|e| match e {
            object_store::Error::PermissionDenied { .. } => {
                failure(StatusCode::FORBIDDEN, "S3 拒绝列举此目录")
            }
            _ => failure(
                StatusCode::BAD_GATEWAY,
                "IAM 已连接，S3 文件列表读取失败，请检查 S3 地址和访问权限。",
            ),
        })?;
    let mut entries: Vec<Value> = page
        .result
        .common_prefixes
        .into_iter()
        .map(|p| json!({"type":"directory","path":format!("{}/",p.as_ref().trim_end_matches('/'))}))
        .collect();
    for file in page.result.objects {
        let path = file.location.as_ref();
        if path != "opencsg_config.json"
            && !path.ends_with('/')
            && path != input.prefix.trim_end_matches('/')
        {
            entries.push(json!({"type":"file","path":path,"size":file.size}));
        }
    }
    Ok(Json(json!({
        "user_id": info.user_id,
        "bucket": bucket,
        "prefix": input.prefix,
        "writable": writable,
        "iam": target.iam,
        "s3": target.s3,
        "entries": entries,
        "cursor": page.page_token,
        "sent_shares": info.sent_shares,
        "received_shares": info.received_shares,
    })))
}

#[derive(Deserialize)]
struct Grant {
    #[serde(flatten)]
    connection: Connection,
    grantee_user_id: String,
    path: String,
    #[serde(rename = "type")]
    kind: Kind,
    permission: Permission,
}
async fn share(
    State(drive): State<Arc<Drive>>,
    Json(input): Json<Grant>,
) -> Result<StatusCode, Failure> {
    let target = drive.target(&input.connection)?;
    let grant = json!({
        "owner_user_id": target.user,
        "grantee_user_id": input.grantee_user_id,
        "path": input.path,
        "type": input.kind,
        "permission": input.permission,
    });
    target.request(Method::PUT, "shares", Some(grant)).await?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct Revoke {
    #[serde(flatten)]
    connection: Connection,
    share_id: String,
}
async fn revoke(
    State(drive): State<Arc<Drive>>,
    Json(input): Json<Revoke>,
) -> Result<StatusCode, Failure> {
    let target = drive.target(&input.connection)?;
    let info = target.info(false).await?;
    if !info
        .sent_shares
        .iter()
        .any(|s| s.owner_user_id == target.user && s.share_id == input.share_id)
    {
        return Err(failure(StatusCode::NOT_FOUND, "这份分享已不存在"));
    }
    if !input
        .share_id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b"-_.~".contains(&c))
    {
        return Err(failure(StatusCode::BAD_REQUEST, "分享 ID 无效"));
    }
    target
        .request(Method::DELETE, &format!("shares/{}", input.share_id), None)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Query, http::HeaderMap, routing::get};

    #[tokio::test]
    async fn browse_uses_paired_s3_and_keeps_signing_credentials_on_the_server() {
        let upstream = Router::new()
            .route("/opencsg/v1/getinfo", post(|Json(request): Json<Value>| async move {
                assert_eq!(request, json!({"user_id":"alice","include_credentials":true}));
                Json(json!({
                    "user_id":"alice","bucket":"alice","sent_shares":[],"received_shares":[],
                    "credentials":{"access_key_id":"test-access","secret_access_key":"test-secret"}
                }))
            }))
            .route("/alice", get(|headers: HeaderMap, Query(params): Query<BTreeMap<String,String>>| async move {
                assert!(headers["authorization"].to_str().unwrap().contains("Credential=test-access/"));
                assert_eq!(params["prefix"],"reports/");
                assert_eq!(params["delimiter"],"/");
                assert_eq!(params["continuation-token"],"earlier");
                r#"<ListBucketResult><Name>alice</Name><IsTruncated>true</IsTruncated><NextContinuationToken>more</NextContinuationToken><CommonPrefixes><Prefix>reports/sub/</Prefix></CommonPrefixes></ListBucketResult>"#
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let drive = Arc::new(Drive {
            endpoints: BTreeMap::from([(address.clone(), address.clone())]),
            http: Client::new(),
        });
        let request = Browse {
            connection: Connection {
                address: format!("{address}/opencsg/v1/getinfo"),
                user_id: "alice".into(),
            },
            bucket: None,
            prefix: "reports/".into(),
            cursor: Some("earlier".into()),
        };
        let Json(data) = browse(State(drive), Json(request)).await.unwrap();
        server.abort();
        assert_eq!(data["cursor"], "more");
        assert_eq!(
            data["entries"],
            json!([{"type":"directory","path":"reports/sub/"}])
        );
        assert!(!data.to_string().contains("test-secret"));
        assert!(!data.to_string().contains("test-access"));
    }
}
