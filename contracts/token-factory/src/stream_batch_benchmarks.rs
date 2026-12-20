//! Resource-cost benchmarks for payment-stream batch operations.

#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, Env, String, Vec};

fn benchmark_setup(env: &Env) -> (Address, u32) {
    let admin = Address::generate(env);
    storage::set_admin(env, &admin);
    let token = crate::types::TokenInfo {
        address: Address::generate(env),
        creator: admin.clone(),
        name: String::from_str(env, "Benchmark"),
        symbol: String::from_str(env, "BENCH"),
        decimals: 7,
        total_supply: 1_000_000_000,
        initial_supply: 1_000_000_000,
        max_supply: None,
        total_burned: 0,
        burn_count: 0,
        metadata_uri: None,
        metadata_version: 0,
        created_at: 0,
        is_paused: false,
        clawback_enabled: false,
        freeze_enabled: false,
    };
    storage::set_token_info(env, 0, &token);
    (admin, 0)
}

fn measure_batch(size: u32) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, crate::TokenFactory);
    env.as_contract(&contract_id, || {
        let (_, token_index) = benchmark_setup(&env);
        let creator = Address::generate(&env);
        let recipient = Address::generate(&env);
        let mut streams = Vec::new(&env);
        for _ in 0..size {
            streams.push_back(crate::types::StreamParams {
                recipient: recipient.clone(),
                token_index,
                total_amount: 1_000,
                start_time: 0,
                end_time: 1_000,
                cliff_time: 0,
            });
        }
        env.budget().reset_unlimited();
        let ids = crate::streaming::batch_create_streams(&env, &creator, streams).unwrap();
        assert_eq!(ids.len(), size);
        std::println!(
            "stream_batch size={} cpu={} memory={}",
            size,
            env.budget().cpu_instruction_cost(),
            env.budget().memory_bytes_cost()
        );
    });
}

#[test]
fn benchmark_stream_batch_create_sizes() {
    measure_batch(1);
    measure_batch(10);
    measure_batch(50);
    measure_batch(crate::stream_types::MAX_BATCH_SIZE);
}
