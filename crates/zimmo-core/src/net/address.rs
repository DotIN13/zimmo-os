//! Which addresses the egress proxy may reach (spec §3.4): the public web, and nothing else.
//!
//! A frame or a backend names a host; what answers is an address. So the rule is about addresses:
//! every address a name resolves to is looked at, and one that is on this machine or on the local
//! network refuses the whole name. The same rule runs twice for each connection: once before the
//! person is asked anything, and once more at the moment the connection is made, on the addresses
//! the connection will really use. A name that answers "public" the first time and "this machine"
//! the second gets nowhere.
//!
//! This Core's own doors are never a destination, even where a test has allowed this machine.

use crate::error::{ZError, ZResult};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

/// Loopback, private, link-local and the like: never a destination for a frame.
pub fn is_private(address: IpAddr) -> bool {
	match address {
		IpAddr::V4(v4) => is_private_v4(v4),
		IpAddr::V6(v6) => is_private_v6(v6),
	}
}

fn is_private_v4(address: Ipv4Addr) -> bool {
	let [a, b, _, _] = address.octets();
	a == 10 // private
		|| a == 127 // this machine
		|| a == 0 // "this network"
		|| (a == 172 && (16..=31).contains(&b)) // private
		|| (a == 192 && b == 168) // private
		|| (a == 169 && b == 254) // link-local, where cloud machines keep their secrets
		|| (a == 100 && (64..=127).contains(&b)) // shared between a provider and its customers; tailnets
		|| a >= 224 // multicast, reserved, broadcast
}

fn is_private_v6(address: Ipv6Addr) -> bool {
	let s = address.segments();
	// an IPv4 address written as IPv6 is judged as the IPv4 address it is
	if let Some(inside) = embedded_v4(address) {
		return is_private_v4(inside);
	}
	address.is_loopback() // ::1
		|| address.is_unspecified() // ::
		|| (s[0] & 0xfe00) == 0xfc00 // fc00::/7, unique local
		|| (s[0] & 0xffc0) == 0xfe80 // fe80::/10, link-local
		|| (s[0] & 0xffc0) == 0xfec0 // fec0::/10, site-local (retired, still routed inside some networks)
		|| (s[0] & 0xff00) == 0xff00 // ff00::/8, multicast
}

/// The IPv4 address an IPv6 address carries, in each of the forms that are routed to it:
/// ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible), 64:ff9b::a.b.c.d (NAT64) and 2002:aabb:ccdd:: (6to4).
fn embedded_v4(address: Ipv6Addr) -> Option<Ipv4Addr> {
	let s = address.segments();
	let low = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
	if s[..5] == [0, 0, 0, 0, 0] && s[5] == 0xffff {
		return Some(low);
	}
	if s[..6] == [0, 0, 0, 0, 0, 0] && (s[6] != 0 || s[7] > 1) {
		return Some(low);
	}
	if s[0] == 0x64 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0] {
		return Some(low);
	}
	if s[0] == 0x2002 {
		return Some(Ipv4Addr::new((s[1] >> 8) as u8, s[1] as u8, (s[2] >> 8) as u8, s[2] as u8));
	}
	None
}

/// Is this one of this machine's own addresses? Only an address of this machine can be listened on.
fn is_this_machine(address: IpAddr) -> bool {
	address.is_loopback() || address.is_unspecified() || std::net::UdpSocket::bind((address, 0)).is_ok()
}

/// The rule, with what one Core adds to it.
#[derive(Default)]
pub struct Policy {
	/// ZIMMO_NET_ALLOW_PRIVATE: the suites' "web" is a server on this machine.
	pub allow_private: bool,
	/// The ports this Core itself listens on.
	pub own_ports: parking_lot::Mutex<Vec<u16>>,
	/// Names a test resolves by hand, and addresses of this machine a test treats as the public web.
	#[cfg(test)]
	pub names: parking_lot::Mutex<std::collections::HashMap<String, Vec<IpAddr>>>,
	#[cfg(test)]
	pub stand_ins: parking_lot::Mutex<Vec<SocketAddr>>,
}

fn refused(host: &str) -> ZError {
	ZError::no_capability(format!("{host} is on this machine or the local network; frames reach only the public web"))
}

impl Policy {
	fn refuses(&self, address: IpAddr, port: Option<u16>) -> bool {
		#[cfg(test)]
		{
			if port.is_some_and(|port| self.stand_ins.lock().contains(&SocketAddr::new(address, port))) {
				return false;
			}
		}
		if port.is_some_and(|p| self.own_ports.lock().contains(&p)) && is_this_machine(address) {
			return true;
		}
		!self.allow_private && is_private(address)
	}

	/// May a key of the person's go out over a line that is not sealed (plain http)? Never, but
	/// for the suites, whose "web" is a server on this machine.
	pub fn plain_keys(&self) -> bool {
		#[cfg(test)]
		{
			if !self.stand_ins.lock().is_empty() {
				return true;
			}
		}
		self.allow_private
	}

	async fn lookup(&self, name: &str) -> Vec<IpAddr> {
		#[cfg(test)]
		{
			if let Some(told) = self.names.lock().get(name).cloned() {
				return told;
			}
		}
		tokio::net::lookup_host((name, 0)).await.map(|found| found.map(|a| a.ip()).collect()).unwrap_or_default()
	}

	/// The addresses behind a host, every one of them allowed, or the reason there are none.
	/// `port` is the port the connection will be made to, when it is known.
	pub async fn addresses(&self, host: &url::Host<&str>, port: Option<u16>) -> ZResult<Vec<IpAddr>> {
		let shown = host.to_string();
		let found = match host {
			url::Host::Ipv4(v4) => vec![IpAddr::V4(*v4)],
			url::Host::Ipv6(v6) => vec![IpAddr::V6(*v6)],
			url::Host::Domain(name) => self.lookup(name).await,
		};
		if found.is_empty() {
			return Err(ZError::not_found(format!("{shown} could not be found")));
		}
		if found.iter().any(|a| self.refuses(*a, port)) {
			return Err(refused(&shown));
		}
		Ok(found)
	}
}

/// The rule again, where a connection is made: the client resolves every name through this, so the
/// addresses it connects to are ones the rule has seen.
pub struct Guard(pub Arc<Policy>);

impl reqwest::dns::Resolve for Guard {
	fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
		let policy = self.0.clone();
		Box::pin(async move {
			let found = policy.addresses(&url::Host::Domain(name.as_str()), None).await.map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
			Ok(Box::new(found.into_iter().map(|a| SocketAddr::new(a, 0))) as reqwest::dns::Addrs)
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn private(text: &str) -> bool {
		is_private(text.parse().unwrap_or_else(|_| panic!("{text} is an address")))
	}

	#[test]
	fn this_machine_and_the_local_network_are_private_in_ipv4() {
		for a in ["127.0.0.1", "127.255.255.254", "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.20.0.1", "172.31.255.255", "192.168.0.1", "192.168.1.9", "169.254.1.1", "169.254.169.254", "100.64.0.1", "100.100.1.1", "100.127.255.255", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255"] {
			assert!(private(a), "{a} must be refused");
		}
		for a in ["93.184.216.34", "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.1.1", "169.253.1.1", "100.63.255.255", "100.128.0.1", "11.0.0.1", "126.255.255.255", "128.0.0.1", "223.255.255.255"] {
			assert!(!private(a), "{a} is the public web");
		}
	}

	#[test]
	fn the_same_addresses_are_private_in_every_ipv6_form() {
		for a in [
			"::1",
			"::",
			"fc00::1",
			"fd00::1",
			"fdff:ffff::1",
			"fe80::1",
			"febf::1",
			"fec0::1",
			"ff02::1",
			// IPv4 inside IPv6: mapped, compatible, NAT64, 6to4
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:10.1.2.3",
			"::ffff:192.168.1.9",
			"::ffff:169.254.169.254",
			"::127.0.0.1",
			"::10.0.0.1",
			"64:ff9b::7f00:1",
			"64:ff9b::10.0.0.1",
			"64:ff9b::c0a8:109",
			"2002:7f00:1::",
			"2002:0a00:0001::1",
			"2002:c0a8:0109::1",
			"2002:a9fe:a9fe::",
		] {
			assert!(private(a), "{a} must be refused");
		}
		for a in ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "::ffff:93.184.216.34", "64:ff9b::808:808", "2002:0808:0808::1", "fbff::1", "fe00::1"] {
			assert!(!private(a), "{a} is the public web");
		}
	}

	fn host(text: &str) -> url::Url {
		url::Url::parse(&format!("http://{text}/")).unwrap_or_else(|_| panic!("{text} is a host"))
	}

	async fn verdict(policy: &Policy, text: &str) -> Result<usize, String> {
		let url = host(text);
		policy.addresses(&url.host().expect("a host"), url.port_or_known_default()).await.map(|found| found.len()).map_err(|e| e.code)
	}

	#[tokio::test]
	async fn a_host_written_as_a_number_or_in_brackets_is_still_the_address_it_is() {
		let policy = Policy::default();
		// every way of writing 127.0.0.1 and its like that a browser's address bar understands
		for a in ["127.0.0.1", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.1", "localhost", "LOCALHOST", "localhost.", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[fd00::1]", "[fe80::1]", "[64:ff9b::a00:1]", "10.1.2.3", "192.168.1.9", "172.20.0.1", "169.254.1.1", "100.100.1.1", "0.0.0.0", "0"] {
			assert_eq!(verdict(&policy, a).await, Err("no_capability".into()), "{a}");
		}
		for a in ["93.184.216.34", "8.8.8.8", "[2606:4700:4700::1111]"] {
			assert_eq!(verdict(&policy, a).await, Ok(1), "{a}");
		}
	}

	#[tokio::test]
	async fn a_name_with_several_addresses_is_refused_when_one_of_them_is_private() {
		let policy = Policy::default();
		let told = |name: &str, list: &[&str]| policy.names.lock().insert(name.to_string(), list.iter().map(|a| a.parse().expect("an address")).collect());
		told("public.test", &["93.184.216.34", "2606:4700:4700::1111"]);
		told("mixed.test", &["93.184.216.34", "10.0.0.5"]);
		told("mixed6.test", &["93.184.216.34", "::ffff:192.168.1.1"]);
		told("rebind.test", &["127.0.0.1"]);
		told("nowhere.test", &[]);
		assert_eq!(verdict(&policy, "public.test").await, Ok(2));
		assert_eq!(verdict(&policy, "mixed.test").await, Err("no_capability".into()), "one private address refuses the name");
		assert_eq!(verdict(&policy, "mixed6.test").await, Err("no_capability".into()));
		assert_eq!(verdict(&policy, "rebind.test").await, Err("no_capability".into()));
		assert_eq!(verdict(&policy, "nowhere.test").await, Err("not_found".into()));
		// and the client's own resolver, which runs when the connection is made, says the same
		use reqwest::dns::Resolve;
		let guard = Guard(Arc::new(policy));
		let told = |name: &str, list: &[&str]| guard.0.names.lock().insert(name.to_string(), list.iter().map(|a| a.parse().expect("an address")).collect());
		told("later.test", &["93.184.216.34"]);
		assert_eq!(guard.resolve("later.test".parse().unwrap()).await.ok().map(|found| found.count()), Some(1));
		told("later.test", &["93.184.216.34", "169.254.169.254"]);
		assert!(guard.resolve("later.test".parse().unwrap()).await.is_err(), "a name that turns private between the check and the connection is refused");
	}

	#[tokio::test]
	async fn this_cores_own_doors_are_refused_even_where_this_machine_is_allowed() {
		let policy = Policy { allow_private: true, ..Default::default() };
		policy.own_ports.lock().push(4699);
		assert_eq!(verdict(&policy, "127.0.0.1:4698").await, Ok(1), "a test's web server on this machine");
		assert_eq!(verdict(&policy, "10.0.0.1").await, Ok(1));
		for a in ["127.0.0.1:4699", "localhost:4699", "[::1]:4699", "0.0.0.0:4699", "127.0.0.2:4699"] {
			assert_eq!(verdict(&policy, a).await, Err("no_capability".into()), "{a}");
		}
	}
}
