use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::process::Stdio;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use prost_reflect::{
    prost_types::{
        field_descriptor_proto::{Label, Type},
        DescriptorProto, OneofDescriptorProto,
    },
    DescriptorPool, DynamicMessage, MapKey, ReflectMessage, Value as Proto,
};
use protox::file::{File, FileResolver, GoogleFileResolver};
use rquickjs::{Context, Function, Promise, Runtime};
use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::archive::SOURCE_LINE_LIMIT;

use super::{Failure, Result};

const JSONATA: &str = include_str!("../../vendor/jsonata/jsonata.min.js");
const SCRIPT: &str = include_str!("extract.js");
const RULES_LIMIT: usize = 1024 * 1024;
const INPUT_LIMIT: usize = 100 * SOURCE_LINE_LIMIT + RULES_LIMIT + 16;
const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const FAILED: Failure = Failure("danmakus-extraction-failed");

pub(super) fn check_rules(rules: &Value) -> Result<()> {
    let version = &rules["version"];
    let valid = version.as_str().is_some_and(|text| !text.is_empty())
        || version.as_f64().is_some_and(|number| number != 0.0);
    if !valid
        || rules["rules"]
            .as_array()
            .is_none_or(|rules| rules.len() > 200)
        || rules.to_string().len() > RULES_LIMIT
    {
        return Err(FAILED);
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub(super) struct Extracted {
    pub(super) source: usize,
    pub(super) event: Value,
}

pub(super) async fn run(rules: Value, rows: Vec<Value>) -> Result<Vec<Extracted>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let input = serde_json::to_vec(&json!({"rules": rules, "rows": rows})).map_err(|_| FAILED)?;
    if input.len() > INPUT_LIMIT {
        return Err(FAILED);
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        let program = std::env::current_exe().map_err(|_| FAILED)?;
        let mut command = tokio::process::Command::new(program);
        command
            .arg("--extract-danmakus")
            .env_clear()
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|_| FAILED)?;
        let mut stdin = child.stdin.take().ok_or(FAILED)?;
        let stdout = child.stdout.take().ok_or(FAILED)?;
        let send = async move { stdin.write_all(&input).await };
        let read = async move {
            let mut output = Vec::new();
            stdout
                .take((OUTPUT_LIMIT + 1) as u64)
                .read_to_end(&mut output)
                .await?;
            if output.len() > OUTPUT_LIMIT {
                return Err(io::Error::other("extraction-output-limit"));
            }
            Ok(output)
        };
        let ((), output, status) =
            tokio::try_join!(send, read, child.wait()).map_err(|_| FAILED)?;
        if !status.success() {
            return Err(FAILED);
        }
        let events: Vec<Extracted> = serde_json::from_slice(&output).map_err(|_| FAILED)?;
        if events.len() > 1000 {
            return Err(FAILED);
        }
        Ok(events)
    })
    .await
    .map_err(|_| Failure("danmakus-extraction-timeout"))?
}

pub fn child() -> io::Result<()> {
    let invalid = || io::Error::other(FAILED.0);
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take((INPUT_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > INPUT_LIMIT {
        return Err(invalid());
    }
    let input = String::from_utf8(bytes).map_err(|_| invalid())?;
    let value: Value = serde_json::from_str(&input).map_err(|_| invalid())?;
    check_rules(&value["rules"]).map_err(|_| invalid())?;
    if value["rows"].as_array().is_none_or(|rows| rows.len() > 100) {
        return Err(invalid());
    }
    let pool = compile_schemas(&value["rules"]["protobufs"]).map_err(|_| invalid())?;
    drop(value);
    let runtime = Runtime::new().map_err(|_| invalid())?;
    runtime.set_memory_limit(128 * 1024 * 1024);
    runtime.set_max_stack_size(512 * 1024);
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    runtime.set_interrupt_handler(Some(Box::new(move || std::time::Instant::now() > deadline)));
    let context = Context::full(&runtime).map_err(|_| invalid())?;
    let output = context
        .with(|ctx| {
            let global = ctx.globals();
            global.set("self", global.clone())?;
            ctx.eval::<(), _>(JSONATA)?;
            global.set("input", input)?;
            global.set(
                "decodeProto",
                Function::new(ctx.clone(), move |name: String, encoded: String| {
                    decode_proto(&pool, &name, &encoded).map(|value| value.to_string())
                })?,
            )?;
            ctx.eval::<Promise<'_>, _>(SCRIPT)?.finish::<String>()
        })
        .map_err(|_| invalid())?;
    if output.len() > OUTPUT_LIMIT {
        return Err(invalid());
    }
    io::stdout().lock().write_all(output.as_bytes())
}

struct Schemas(HashMap<String, File>);

impl FileResolver for Schemas {
    fn open_file(&self, name: &str) -> std::result::Result<File, protox::Error> {
        match self.0.get(name) {
            Some(file) => Ok(file.clone()),
            None => GoogleFileResolver::new().open_file(name),
        }
    }
}

fn compile_schemas(value: &Value) -> Result<DescriptorPool> {
    if value.is_null() {
        return Ok(DescriptorPool::new());
    }
    let schemas = value
        .as_array()
        .filter(|schemas| schemas.len() <= 64)
        .ok_or(FAILED)?;
    let mut files = HashMap::with_capacity(schemas.len());
    let mut names = Vec::with_capacity(schemas.len());
    for (index, schema) in schemas.iter().enumerate() {
        let name = schema["name"]
            .as_str()
            .filter(|name| name.ends_with(".proto"))
            .map(str::to_owned)
            .unwrap_or_else(|| format!("schema-{index}.proto"));
        let source = schema["proto"].as_str().ok_or(FAILED)?;
        let file = File::from_source(&name, source).map_err(|_| FAILED)?;
        if files.insert(name.clone(), file).is_some() {
            return Err(FAILED);
        }
        names.push(name);
    }
    let mut compiler = protox::Compiler::with_file_resolver(Schemas(files));
    compiler
        .include_imports(true)
        .open_files(names)
        .map_err(|_| FAILED)?;
    let mut descriptors = compiler.file_descriptor_set();
    for file in &mut descriptors.file {
        if file.syntax.as_deref() == Some("proto3") {
            for message in &mut file.message_type {
                keep_scalar_presence(message);
            }
        }
    }
    DescriptorPool::from_file_descriptor_set(descriptors).map_err(|_| FAILED)
}

// ProtobufJS includes a wire-present scalar even if it holds its default.
// Synthetic oneofs restore that distinction without changing wire types.
fn keep_scalar_presence(message: &mut DescriptorProto) {
    if message
        .options
        .as_ref()
        .is_none_or(|options| options.map_entry != Some(true))
    {
        let mut names: std::collections::HashSet<_> = message
            .oneof_decl
            .iter()
            .filter_map(|oneof| oneof.name.clone())
            .chain(message.field.iter().filter_map(|field| field.name.clone()))
            .collect();
        for field in &mut message.field {
            if field.oneof_index.is_some()
                || field.label() == Label::Repeated
                || matches!(field.r#type(), Type::Message | Type::Group)
            {
                continue;
            }
            let mut name = format!("_{}", field.name());
            while !names.insert(name.clone()) {
                name.insert(0, '_');
            }
            field.proto3_optional = Some(true);
            field.oneof_index = Some(message.oneof_decl.len() as i32);
            message.oneof_decl.push(OneofDescriptorProto {
                name: Some(name),
                options: None,
            });
        }
    }
    for nested in &mut message.nested_type {
        keep_scalar_presence(nested);
    }
}

fn decode_proto(pool: &DescriptorPool, name: &str, encoded: &str) -> Option<Value> {
    if encoded.len() > 256 * 1024 {
        return None;
    }
    let base64: String = encoded
        .chars()
        .take_while(|ch| *ch != '=')
        .filter_map(|ch| match ch {
            '-' => Some('+'),
            '_' => Some('/'),
            ch if ch.is_ascii_alphanumeric() || ch == '+' || ch == '/' => Some(ch),
            _ => None,
        })
        .collect();
    let bytes = STANDARD_NO_PAD.decode(base64).ok()?;
    let descriptor = pool.get_message_by_name(name.strip_prefix('.').unwrap_or(name))?;
    let message = DynamicMessage::decode(descriptor, bytes.as_slice()).ok()?;
    Some(convert_message(&message))
}

fn convert_message(message: &DynamicMessage) -> Value {
    let mut output = Map::new();
    for field in message.descriptor().fields() {
        if field.is_list() || field.is_map() || message.has_field(&field) {
            output.insert(
                field.name().to_owned(),
                convert_value(&message.get_field(&field)),
            );
        }
    }
    Value::Object(output)
}

fn convert_value(value: &Proto) -> Value {
    match value {
        Proto::Bool(value) => json!(value),
        Proto::I32(value) => json!(value),
        Proto::I64(value) => json!(*value as f64),
        Proto::U32(value) => json!(value),
        Proto::U64(value) => json!(*value as f64),
        Proto::F32(value) => json!(f64::from(*value)),
        Proto::F64(value) => json!(value),
        Proto::String(value) => json!(value),
        Proto::Bytes(bytes) => json!(base64::engine::general_purpose::STANDARD.encode(bytes)),
        Proto::EnumNumber(value) => json!(value),
        Proto::Message(message) => convert_message(message),
        Proto::List(items) => Value::Array(items.iter().map(convert_value).collect()),
        Proto::Map(items) => Value::Object(
            items
                .iter()
                .map(|(key, value)| {
                    let key = match key {
                        MapKey::Bool(value) => value.to_string(),
                        MapKey::I32(value) => value.to_string(),
                        MapKey::I64(value) => value.to_string(),
                        MapKey::U32(value) => value.to_string(),
                        MapKey::U64(value) => value.to_string(),
                        MapKey::String(value) => value.clone(),
                    };
                    (key, convert_value(value))
                })
                .collect(),
        ),
    }
}
