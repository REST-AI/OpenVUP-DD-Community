use super::routes::{Endpoint, System};
use system_configuration::{
    core_foundation::{
        array::CFArray,
        base::{CFType, TCFType},
        dictionary::CFDictionary,
        number::CFNumber,
        string::CFString,
    },
    dynamic_store::SCDynamicStoreBuilder,
};

pub(super) fn settings() -> Option<System> {
    let store = SCDynamicStoreBuilder::new("OpenVUP DD").build()?;
    match store.get_proxies() {
        Some(settings) => decode(&settings),
        None => Some(System::default()),
    }
}

fn decode(map: &CFDictionary<CFString, CFType>) -> Option<System> {
    let number = |key: &str| {
        map.find(&CFString::new(key))?
            .downcast::<CFNumber>()?
            .to_i32()
    };
    let enabled = |name| number(name) == Some(1);
    if enabled("ProxyAutoConfigEnable") || enabled("ProxyAutoDiscoveryEnable") {
        return None;
    }
    let server = |prefix: &str, scheme: &str| {
        let host = map
            .find(&CFString::new(&format!("{prefix}Proxy")))?
            .downcast::<CFString>()?;
        let port = number(&format!("{prefix}Port"))?;
        Endpoint::parse(&format!("{scheme}://{host}:{port}"))
    };
    let endpoint = if enabled("HTTPSEnable") {
        Some(server("HTTPS", "http")?)
    } else if enabled("SOCKSEnable") {
        Some(server("SOCKS", "socks5h")?)
    } else {
        None
    };
    let mut exceptions = Vec::new();
    if let Some(list) = map.find(&CFString::new("ExceptionsList")) {
        let entries = list.downcast::<CFArray>()?;
        for entry in entries.get_all_values() {
            // SAFETY: SystemConfiguration returns an array of CF objects.
            // Retain each value while checking its type and copying its string.
            let item = unsafe { CFType::wrap_under_get_rule(entry) };
            exceptions.push(item.downcast::<CFString>()?.to_string());
        }
    }
    Some(System {
        endpoint,
        exceptions: exceptions.join(","),
    })
}

// AppKit requires the main thread. Startup already runs there; recovery
// dispatches only the dialog and never holds the monitor lock while waiting.
pub(super) fn confirm(runtime: bool) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn};
    use objc2_foundation::NSString;
    let show = |main| {
        let alert = NSAlert::new(main);
        alert.setMessageText(&NSString::from_str("OpenVUP DD · 本机代理连接失败"));
        alert.setInformativeText(&NSString::from_str(if runtime {
            "通过本机代理连续连接 B 站失败，也可能是网络暂时中断。是否允许房间查询在这个代理不可用时临时直连？代理恢复后会自动切回。登录窗口、视频和发送弹幕保持原设置。"
        } else {
            "如需代理，请先启动代理软件，再选「保留原设置」。选择「本次直连」会让 DD 的原生接口（含已授权账号的身份核验）、更新和后台服务绕过代理。登录窗口、关注列表和视频仍使用 macOS 网络设置。"
        }));
        alert.addButtonWithTitle(&NSString::from_str("保留原设置"));
        alert.addButtonWithTitle(&NSString::from_str(if runtime {
            "允许临时直连"
        } else {
            "本次直连"
        }));
        alert.runModal() == NSAlertSecondButtonReturn
    };
    if let Some(main) = MainThreadMarker::new() {
        show(main)
    } else {
        let mut approved = false;
        dispatch2::DispatchQueue::main().exec_sync(|| {
            if let Some(main) = MainThreadMarker::new() {
                approved = show(main);
            }
        });
        approved
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::routes::{Routes, Site};
    fn entry(name: &str, value: impl TCFType) -> (CFString, CFType) {
        (CFString::new(name), value.as_CFType())
    }

    #[test]
    fn system_proxy_prefers_https_and_preserves_exceptions() {
        let map = CFDictionary::from_CFType_pairs(&[
            entry("HTTPSEnable", CFNumber::from(1)),
            entry("HTTPSProxy", CFString::new("127.0.0.1")),
            entry("HTTPSPort", CFNumber::from(8080)),
            entry("SOCKSEnable", CFNumber::from(1)),
            entry("SOCKSProxy", CFString::new("localhost")),
            entry("SOCKSPort", CFNumber::from(1080)),
            entry(
                "ExceptionsList",
                CFArray::from_CFTypes(&[CFString::new("api.bilibili.com")]),
            ),
        ]);
        let routes = Routes::resolve(decode(&map).unwrap(), |_| None);
        assert_eq!(
            routes.room(Site::Live),
            Endpoint::parse("http://127.0.0.1:8080").as_ref()
        );
        assert!(routes.room(Site::Account).is_none());
    }

    #[test]
    fn socks_only_and_automatic_configuration() {
        let mut entries = vec![
            entry("SOCKSEnable", CFNumber::from(1)),
            entry("SOCKSProxy", CFString::new("::1")),
            entry("SOCKSPort", CFNumber::from(1080)),
        ];
        assert_eq!(
            decode(&CFDictionary::from_CFType_pairs(&entries))
                .unwrap()
                .endpoint,
            Endpoint::parse("socks5h://[::1]:1080")
        );
        for key in ["ProxyAutoConfigEnable", "ProxyAutoDiscoveryEnable"] {
            entries.push(entry(key, CFNumber::from(1)));
            assert!(decode(&CFDictionary::from_CFType_pairs(&entries)).is_none());
            entries.pop();
        }
    }
}
