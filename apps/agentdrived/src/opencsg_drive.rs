//! OpenCSG Drive management calls and S3 listings for the local dashboard.
mod files;

use std::time::Duration;

use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use object_store::{
    aws::{AmazonS3, AmazonS3Builder, S3ConditionalPut},
    list::{PaginatedListOptions, PaginatedListStore},
};
use reqwest::{Client, Method, RequestBuilder, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LOCAL_IAM: &str = "http://127.0.0.1:19851";
const LOCAL_S3: &str = "http://127.0.0.1:19855";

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
        .with_state(http))
}

#[derive(Deserialize)]
struct Connection {
    address: String,
    s3_address: Option<String>,
    user_id: String,
}
struct Target<'a> {
    iam: String,
    s3: String,
    user: &'a str,
    http: &'a Client,
}

impl Connection {
    fn target<'a>(&'a self, http: &'a Client) -> Result<Target<'a>, Failure> {
        let address = endpoint(&self.address)
            .ok_or_else(|| failure(StatusCode::BAD_REQUEST, "请输入完整的 IAM 服务地址"))?;
        let iam = address
            .strip_suffix("/opencsg/v1/getinfo")
            .or_else(|| address.strip_suffix("/opencsg/v1"))
            .unwrap_or(&address);
        let s3 = match self.s3_address.as_deref() {
            Some(input) => endpoint(input),
            None if matches!(iam, LOCAL_IAM | "http://localhost:19851") => {
                Some(LOCAL_S3.to_owned())
            }
            None => None,
        }
        .ok_or_else(|| failure(StatusCode::BAD_REQUEST, "请输入完整的 S3 服务地址"))?;
        Ok(Target {
            iam: iam.into(),
            s3,
            user: &self.user_id,
            http,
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

async fn send_iam_request(req: RequestBuilder) -> Result<Response, Failure> {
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

impl Target<'_> {
    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http
            .request(method, format!("{}/opencsg/v1/{path}", self.iam))
    }

    fn store(&self, info: &Info, bucket: &str) -> Result<AmazonS3, Failure> {
        let keys = info
            .credentials
            .as_ref()
            .ok_or_else(|| failure(StatusCode::BAD_GATEWAY, "IAM 未返回 S3 凭据"))?;
        AmazonS3Builder::new()
            .with_endpoint(&self.s3)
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
        let mut request = self
            .request(Method::GET, "getinfo")
            .query(&[("user_id", self.user)]);
        if !keys {
            request = request.query(&[("include_credentials", false)]);
        }
        let info: Info = send_iam_request(request)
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
    State(http): State<Client>,
    Json(input): Json<Browse>,
) -> Result<Json<Value>, Failure> {
    let target = input.connection.target(&http)?;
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
    State(http): State<Client>,
    Json(input): Json<Grant>,
) -> Result<StatusCode, Failure> {
    let target = input.connection.target(&http)?;
    let grant = json!({
        "owner_user_id": target.user,
        "grantee_user_id": input.grantee_user_id,
        "path": input.path,
        "type": input.kind,
        "permission": input.permission,
    });
    send_iam_request(target.request(Method::PUT, "shares").json(&grant)).await?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct Revoke {
    #[serde(flatten)]
    connection: Connection,
    share_id: String,
}
async fn revoke(
    State(http): State<Client>,
    Json(input): Json<Revoke>,
) -> Result<StatusCode, Failure> {
    let target = input.connection.target(&http)?;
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
    send_iam_request(target.request(Method::DELETE, &format!("shares/{}", input.share_id))).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Query, http::HeaderMap, routing::get};
    use std::collections::BTreeMap;

    #[test]
    fn custom_iam_requires_a_valid_s3_endpoint() {
        let http = Client::new();
        let mut connection = Connection {
            address: LOCAL_IAM.into(),
            s3_address: None,
            user_id: "alice".into(),
        };
        assert_eq!(connection.target(&http).unwrap().s3, LOCAL_S3);
        connection.address = "https://iam.example".into();
        for value in [
            None,
            Some(""),
            Some("file:///tmp"),
            Some("https://s3.example/?token=x"),
        ] {
            connection.s3_address = value.map(str::to_owned);
            assert!(matches!(
                connection.target(&http),
                Err((StatusCode::BAD_REQUEST, _))
            ));
        }
    }

    #[tokio::test]
    async fn browse_uses_paired_s3_and_keeps_signing_credentials_on_the_server() {
        let iam = Router::new()
            .route("/opencsg/v1/getinfo", get(|Query(params): Query<BTreeMap<String,String>>| async move {
                assert_eq!(params, BTreeMap::from([("user_id".into(),"alice".into())]));
                Json(json!({
                    "user_id":"alice","bucket":"alice","sent_shares":[],"received_shares":[],
                    "credentials":{"access_key_id":"test-access","secret_access_key":"test-secret"}
                }))
            }));
        let s3 = Router::new()
            .route("/alice", get(|headers: HeaderMap, Query(params): Query<BTreeMap<String,String>>| async move {
                assert!(headers["authorization"].to_str().unwrap().contains("Credential=test-access/"));
                assert_eq!(params["prefix"],"reports/");
                assert_eq!(params["delimiter"],"/");
                assert_eq!(params["continuation-token"],"earlier");
                r#"<ListBucketResult><Name>alice</Name><IsTruncated>true</IsTruncated><NextContinuationToken>more</NextContinuationToken><CommonPrefixes><Prefix>reports/sub/</Prefix></CommonPrefixes></ListBucketResult>"#
            }));
        let iam_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let iam_address = format!("http://{}", iam_listener.local_addr().unwrap());
        let iam_server = tokio::spawn(async move { axum::serve(iam_listener, iam).await.unwrap() });
        let s3_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let s3_address = format!("http://{}", s3_listener.local_addr().unwrap());
        let s3_server = tokio::spawn(async move { axum::serve(s3_listener, s3).await.unwrap() });
        let request = Browse {
            connection: Connection {
                address: format!("{iam_address}/opencsg/v1/getinfo"),
                s3_address: Some(format!("{s3_address}/")),
                user_id: "alice".into(),
            },
            bucket: None,
            prefix: "reports/".into(),
            cursor: Some("earlier".into()),
        };
        let Json(data) = browse(State(Client::new()), Json(request)).await.unwrap();
        iam_server.abort();
        s3_server.abort();
        assert_eq!(data["iam"], iam_address);
        assert_eq!(data["s3"], s3_address);
        assert_eq!(data["cursor"], "more");
        assert_eq!(
            data["entries"],
            json!([{"type":"directory","path":"reports/sub/"}])
        );
        assert!(!data.to_string().contains("test-secret"));
        assert!(!data.to_string().contains("test-access"));
    }
}
