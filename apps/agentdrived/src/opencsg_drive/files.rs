use super::{Connection, Drive, Failure, Info, Kind, Permission, failure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use object_store::{
    Attribute, GetOptions, ObjectStore, PutMode, PutOptions, UpdateVersion, aws::AmazonS3,
    path::Path,
};
use serde::Deserialize;
use std::sync::Arc;

const PREVIEW_BYTES: usize = 8 * 1024 * 1024;

pub(super) fn routes() -> Router<Arc<Drive>> {
    Router::new()
        .route("/api/opencsg-drive/file", post(preview).put(save))
        .layer(DefaultBodyLimit::max(PREVIEW_BYTES))
}

#[derive(Deserialize)]
struct File {
    #[serde(flatten)]
    connection: Connection,
    bucket: String,
    path: String,
}

impl File {
    fn permission(&self, info: &Info) -> Result<Permission, Failure> {
        if self.bucket == info.bucket {
            return Ok(Permission::Rw);
        }
        let mut access = None;
        for share in &info.received_shares {
            if share.bucket != self.bucket || share.grantee_user_id != info.user_id {
                continue;
            }
            let matches = match share.kind {
                Kind::File => self.path == share.path,
                Kind::Directory => {
                    share.path.is_empty()
                        || self
                            .path
                            .strip_prefix(share.path.trim_end_matches('/'))
                            .is_some_and(|rest| rest.starts_with('/'))
                }
            };
            if matches {
                if share.permission == Permission::Rw {
                    return Ok(Permission::Rw);
                }
                access = Some(Permission::R);
            }
        }
        access.ok_or_else(|| failure(StatusCode::FORBIDDEN, "当前用户没有此文件的访问权限"))
    }

    async fn open(&self, drive: &Drive) -> Result<(AmazonS3, Path, Permission), Failure> {
        let invalid = || failure(StatusCode::BAD_REQUEST, "请选择有效的文件路径");
        let key = Path::parse(&self.path).map_err(|_| invalid())?;
        if self.path.is_empty() || key.as_ref() != self.path || self.path == "opencsg_config.json" {
            return Err(invalid());
        }
        let target = drive.target(&self.connection)?;
        let info = target.info(true).await?;
        let access = self.permission(&info)?;
        Ok((target.store(&info, &self.bucket)?, key, access))
    }
}

fn storage_error(error: object_store::Error) -> Failure {
    match error {
        object_store::Error::NotFound { .. } => failure(StatusCode::NOT_FOUND, "文件已不存在"),
        object_store::Error::PermissionDenied { .. } => {
            failure(StatusCode::FORBIDDEN, "S3 拒绝访问此文件")
        }
        object_store::Error::Precondition { .. } | object_store::Error::AlreadyExists { .. } => {
            failure(StatusCode::CONFLICT, "文件已经更新，请重新打开后编辑")
        }
        _ => failure(StatusCode::BAD_GATEWAY, "S3 文件操作失败"),
    }
}

async fn preview(
    State(drive): State<Arc<Drive>>,
    Json(file): Json<File>,
) -> Result<Response, Failure> {
    let (store, key, permission) = file.open(&drive).await?;
    let head = store
        .get_opts(
            &key,
            GetOptions {
                head: true,
                ..Default::default()
            },
        )
        .await
        .map_err(storage_error)?;
    let size = head.meta.size;
    let etag = head.meta.e_tag;
    let bytes = if size == 0 {
        Bytes::new()
    } else {
        let range = (size > PREVIEW_BYTES as u64).then(|| (0..PREVIEW_BYTES as u64).into());
        store
            .get_opts(
                &key,
                GetOptions {
                    if_match: etag.clone(),
                    range,
                    ..Default::default()
                },
            )
            .await
            .map_err(storage_error)?
            .bytes()
            .await
            .map_err(storage_error)?
    };
    let mut response = bytes.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-file-size", size.into());
    headers.insert("x-edit-limit", (PREVIEW_BYTES as u64).into());
    headers.insert(
        "x-file-writable",
        HeaderValue::from_static(if permission == Permission::Rw && etag.is_some() {
            "true"
        } else {
            "false"
        }),
    );
    if let Some(value) = etag.and_then(|v| HeaderValue::from_str(&v).ok()) {
        headers.insert(header::ETAG, value);
    }
    if let Some(value) = head
        .attributes
        .get(&Attribute::ContentType)
        .and_then(|v| HeaderValue::from_str(v.as_ref()).ok())
    {
        headers.insert("x-file-type", value);
    }
    Ok(response)
}

async fn save(
    State(drive): State<Arc<Drive>>,
    Query(file): Query<File>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<StatusCode, Failure> {
    let (store, key, permission) = file.open(&drive).await?;
    if permission != Permission::Rw {
        return Err(failure(StatusCode::FORBIDDEN, "当前用户只有读取权限"));
    }
    let etag = headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| failure(StatusCode::PRECONDITION_REQUIRED, "请打开文件后再保存"))?;
    let head = store
        .get_opts(
            &key,
            GetOptions {
                head: true,
                ..Default::default()
            },
        )
        .await
        .map_err(storage_error)?;
    if head.meta.e_tag.as_deref() != Some(etag) {
        return Err(failure(
            StatusCode::CONFLICT,
            "文件已经更新，请重新打开后编辑",
        ));
    }
    let options = PutOptions {
        mode: PutMode::Update(UpdateVersion {
            e_tag: head.meta.e_tag,
            version: head.meta.version,
        }),
        attributes: head.attributes,
        ..Default::default()
    };
    store
        .put_opts(&key, bytes.into(), options)
        .await
        .map_err(storage_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests;
