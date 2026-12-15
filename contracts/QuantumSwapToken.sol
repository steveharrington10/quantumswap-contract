// SPDX-License-Identifier: MIT
pragma solidity 0.7.6;

/**
 * @dev Standard ERC-20 interface.
 */
interface IERC20 {
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
}

/**
 * @title QuantumSwapToken
 * @notice Fixed-supply ERC-20 token for the QuantumCoin blockchain.
 *
 * Design notes:
 * - The entire supply is minted to the deployer in the constructor. There is no
 *   owner, no mint, no burn and no pause: the supply can never change afterwards.
 * - Written for Solidity 0.7.6, which has NO built-in overflow/underflow checks.
 *   Every arithmetic operation below is therefore guarded explicitly, or is
 *   provably unable to overflow (see comments at each site).
 * - Uses `address` only as an opaque type (no casts to uint160, no ecrecover,
 *   no assembly), so it is independent of address width and works with
 *   QuantumCoin's 32-byte addresses. Compile with QuantumCoin's solc 0.7.6.
 */
contract QuantumSwapToken is IERC20 {
    /// @notice Token name, e.g. "QuantumSwap".
    string public name;

    /// @notice Token symbol, e.g. "QSWAP".
    string public symbol;

    /// @notice Number of decimals used for display (base units per token = 10**decimals).
    uint8 public decimals;

    /// @notice Total supply in base units. Fixed at deployment.
    uint256 public override totalSupply;

    /// @dev Largest accepted decimals. Values above 18 break or confuse many wallets,
    ///      explorers and front-ends, so the common ERC-20 maximum is enforced.
    uint256 private constant MAX_DECIMALS = 18;

    /// @dev Largest accepted supply in WHOLE tokens (one quadrillion). This is a sanity
    ///      cap that catches the most likely deploy mistake: passing a supply that was
    ///      already multiplied by 10**decimals (e.g. 1e9 * 1e18 instead of 1e9).
    uint256 private constant MAX_WHOLE_SUPPLY = 1e15;

    /// @dev Token balance of each account, in base units.
    mapping(address => uint256) private _balances;

    /// @dev Allowances: owner => spender => remaining amount the spender may transfer.
    mapping(address => mapping(address => uint256)) private _allowances;

    /**
     * @param name_        Token name. Must not be empty.
     * @param symbol_      Token symbol. Must not be empty.
     * @param totalSupply_ Supply in WHOLE tokens (e.g. 1000000000 for one billion tokens).
     *                     It is multiplied by 10**decimals_ to get the supply in base units.
     *                     Do NOT pass a value already scaled by 10**decimals_.
     *                     Must be between 1 and 1e15 (MAX_WHOLE_SUPPLY).
     * @param decimals_    Number of decimals (18 is the common choice). Must be <= 18.
     *                     Taken as uint256 (not uint8) on purpose: Solidity 0.7.6 silently
     *                     truncates an out-of-range uint8 argument to its low byte (256 -> 0,
     *                     274 -> 18), and some encoders (e.g. quantumcoin.js ContractFactory)
     *                     do not range-check it. As uint256, every value above 18 reverts.
     */
    constructor(string memory name_, string memory symbol_, uint256 totalSupply_, uint256 decimals_) {
        // A zero supply would deploy a permanently useless token (supply is fixed).
        require(totalSupply_ > 0, "QSWAP: zero supply");
        require(totalSupply_ <= MAX_WHOLE_SUPPLY, "QSWAP: supply too large");
        require(decimals_ <= MAX_DECIMALS, "QSWAP: decimals too large");
        // Name and symbol are immutable after deployment; an empty value would be permanent.
        require(bytes(name_).length > 0, "QSWAP: empty name");
        require(bytes(symbol_).length > 0, "QSWAP: empty symbol");

        // Safe: 10**18 fits easily in uint256.
        uint256 scale = 10 ** decimals_;

        // With the caps above the product is at most 1e15 * 1e18 = 1e33, far below
        // 2**256, so it cannot overflow. The check is kept as defence in depth in case
        // the caps are ever raised (0.7.6 has no built-in overflow checks).
        uint256 supply = totalSupply_ * scale;
        require(supply / totalSupply_ == scale, "QSWAP: supply overflow");

        name = name_;
        symbol = symbol_;
        decimals = uint8(decimals_); // safe: decimals_ <= 18 checked above
        totalSupply = supply;

        // Mint the whole supply to the deployer.
        _balances[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    /// @notice Returns the token balance of `account`, in base units.
    function balanceOf(address account) external view override returns (uint256) {
        return _balances[account];
    }

    /// @notice Returns how many base units `spender` may still transfer on behalf of `owner`.
    function allowance(address owner, address spender) external view override returns (uint256) {
        return _allowances[owner][spender];
    }

    /**
     * @notice Sets `spender`'s allowance over the caller's tokens to `amount`.
     * @dev Beware of the well-known ERC-20 approve race: if you change a non-zero
     *      allowance to another non-zero value, the spender can front-run and spend
     *      both the old and new amounts. Prefer increaseAllowance/decreaseAllowance,
     *      or set the allowance to 0 first.
     *      Approving type(uint256).max gives an unlimited allowance that is never
     *      decreased by transferFrom.
     */
    function approve(address spender, uint256 amount) external override returns (bool) {
        _approve(msg.sender, spender, amount);
        return true;
    }

    /**
     * @notice Atomically increases `spender`'s allowance by `addedValue`.
     * @dev Safe alternative to approve() that avoids the approve race.
     */
    function increaseAllowance(address spender, uint256 addedValue) external returns (bool) {
        uint256 current = _allowances[msg.sender][spender];
        uint256 updated = current + addedValue;
        // Overflow check (no built-in checks in 0.7.6).
        require(updated >= current, "QSWAP: allowance overflow");
        _approve(msg.sender, spender, updated);
        return true;
    }

    /**
     * @notice Atomically decreases `spender`'s allowance by `subtractedValue`.
     * @dev Reverts if the current allowance is smaller than `subtractedValue`.
     */
    function decreaseAllowance(address spender, uint256 subtractedValue) external returns (bool) {
        uint256 current = _allowances[msg.sender][spender];
        // Underflow check (no built-in checks in 0.7.6).
        require(current >= subtractedValue, "QSWAP: decreased allowance below zero");
        _approve(msg.sender, spender, current - subtractedValue);
        return true;
    }

    /// @notice Moves `amount` base units from the caller to `to`.
    function transfer(address to, uint256 amount) external override returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    /**
     * @notice Moves `amount` base units from `from` to `to` using the caller's allowance.
     * @dev An allowance of type(uint256).max is treated as unlimited and is not
     *      decreased (same behaviour as OpenZeppelin ERC20 v4+).
     *      When a limited allowance is decreased, an Approval event with the new
     *      remaining allowance is emitted, so indexers that rebuild allowances from
     *      events stay accurate.
     */
    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        // Checked first so the revert reason is accurate: without it, a zero-amount
        // transferFrom from address(0) would fail inside _approve with the misleading
        // "approve from zero address".
        require(from != address(0), "QSWAP: transfer from zero address");
        uint256 allowed = _allowances[from][msg.sender];
        if (allowed != type(uint256).max) {
            // Underflow check (no built-in checks in 0.7.6).
            require(allowed >= amount, "QSWAP: insufficient allowance");
            _approve(from, msg.sender, allowed - amount);
        }
        _transfer(from, to, amount);
        return true;
    }

    /// @dev Sets the allowance and emits Approval.
    function _approve(address owner, address spender, uint256 amount) private {
        require(owner != address(0), "QSWAP: approve from zero address");
        require(spender != address(0), "QSWAP: approve to zero address");
        _allowances[owner][spender] = amount;
        emit Approval(owner, spender, amount);
    }

    /**
     * @dev Moves tokens between accounts and emits Transfer.
     *      Transfers to the zero address are rejected, so tokens cannot be
     *      accidentally burned (the supply is fixed).
     *      Transfers to this token contract itself are rejected too: the contract
     *      has no way to send tokens out, so they would be stuck forever.
     */
    function _transfer(address from, address to, uint256 amount) private {
        require(from != address(0), "QSWAP: transfer from zero address");
        require(to != address(0), "QSWAP: transfer to zero address");
        require(to != address(this), "QSWAP: transfer to token contract");

        uint256 fromBalance = _balances[from];
        // Underflow check (no built-in checks in 0.7.6).
        require(fromBalance >= amount, "QSWAP: insufficient balance");
        _balances[from] = fromBalance - amount;

        // Cannot overflow: the sum of all balances always equals totalSupply,
        // which itself fits in uint256. Reading _balances[to] AFTER the debit
        // above also makes self-transfers (from == to) correct.
        _balances[to] = _balances[to] + amount;

        emit Transfer(from, to, amount);
    }
}
