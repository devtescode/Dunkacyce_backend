const User = require("../Models/user.models");

const STATUS_ALIASES = {
  all: null,
  paid: "Paid",
  successful: "Paid",
  success: "Paid",
  // Checkout initialization is Unpaid; only Paystack confirms a Paid record.
  pending: "Unpaid",
  unpaid: "Unpaid",
  failed: "Failed",
  cancelled: "Cancelled",
  canceled: "Cancelled",
};

const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toPositiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parsePagination = (query = {}) => {
  const page = toPositiveInt(query.page, 1);
  const limit = Math.min(toPositiveInt(query.limit, 10), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const parseDateParts = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
};

// Nigeria is UTC+1. Build WAT calendar-day boundaries as UTC instants.
const watDayStart = ({ year, month, day }) =>
  new Date(Date.UTC(year, month - 1, day, -1, 0, 0, 0));

const watDayEndExclusive = ({ year, month, day }) =>
  new Date(Date.UTC(year, month - 1, day + 1, -1, 0, 0, 0));

const normalizeStatuses = (raw) => {
  if (!raw) return [];
  const values = Array.isArray(raw) ? raw : String(raw).split(",");
  const statuses = values
    .map((value) => String(value).trim().toLowerCase())
    .filter(Boolean)
    .map((value) => STATUS_ALIASES[value] ?? value)
    .filter(Boolean);
  return [...new Set(statuses)];
};

async function buildPaymentFilter(query = {}, { userId } = {}) {
  const filter = {};
  if (userId) filter.userId = String(userId);

  const search = typeof query.search === "string" ? query.search.trim() : "";
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    const or = [
      { reference: regex },
      { paymentMethod: regex },
      { paymentStatus: regex },
      { hostel: regex },
      { room: regex },
    ];

    if (/^[a-f\d]{24}$/i.test(search)) or.push({ _id: search });
    or.push({
      $expr: {
        $regexMatch: {
          input: { $toString: "$_id" },
          regex: escapeRegex(search),
          options: "i",
        },
      },
    });

    const matchingUsers = await User.find({
      $or: [{ fullName: regex }, { email: regex }],
    })
      .select("_id")
      .lean();
    if (matchingUsers.length) {
      or.push({ userId: { $in: matchingUsers.map((user) => String(user._id)) } });
    }

    filter.$or = or;
  }

  const statuses = normalizeStatuses(query.status);
  if (statuses.length) filter.paymentStatus = { $in: statuses };

  const method = typeof query.paymentMethod === "string" ? query.paymentMethod.trim() : "";
  if (method) filter.paymentMethod = new RegExp(escapeRegex(method), "i");

  const minAmount = Number(query.minAmount);
  const maxAmount = Number(query.maxAmount);
  const amount = {};
  if (query.minAmount !== undefined && Number.isFinite(minAmount) && minAmount >= 0) {
    amount.$gte = minAmount;
  }
  if (query.maxAmount !== undefined && Number.isFinite(maxAmount) && maxAmount >= 0) {
    amount.$lte = maxAmount;
  }
  if (Object.keys(amount).length) filter.total = amount;

  const start = parseDateParts(query.startDate);
  const end = parseDateParts(query.endDate);
  const dateField = query.dateField === "paidAt" ? "paidAt" : "createdAt";
  const dateRange = {};
  if (start) dateRange.$gte = watDayStart(start);
  if (end) dateRange.$lt = watDayEndExclusive(end);
  if (Object.keys(dateRange).length) filter[dateField] = dateRange;

  return { filter, pagination: parsePagination(query), dateField };
}

async function paymentSummary(Model, filter) {
  const [result] = await Model.aggregate([
    { $match: filter },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        totalAmount: { $sum: { $ifNull: ["$total", 0] } },
        paidCount: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, 1, 0] },
        },
        unpaidCount: {
          $sum: {
            $cond: [
              { $in: ["$paymentStatus", ["Unpaid", "Pending"]] },
              1,
              0,
            ],
          },
        },
        paidAmount: {
          $sum: {
            $cond: [
              { $eq: ["$paymentStatus", "Paid"] },
              { $ifNull: ["$total", 0] },
              0,
            ],
          },
        },
      },
    },
  ]);

  return {
    count: result?.count ?? 0,
    totalAmount: result?.totalAmount ?? 0,
    paidCount: result?.paidCount ?? 0,
    unpaidCount: result?.unpaidCount ?? 0,
    paidAmount: result?.paidAmount ?? 0,
  };
}

function mapPayment(order, { includeCustomer = false } = {}) {
  const subtotal =
    Number(order.total ?? 0) - Number(order.deliveryFee ?? 0);
  const mapped = {
    _id: order._id,
    reference: order.reference ?? "",
    total: order.total ?? 0,
    subtotal: Number.isFinite(subtotal) ? Math.max(0, subtotal) : 0,
    deliveryFee: order.deliveryFee ?? 0,
    discount: 0,
    amountPaid: order.amountPaid ?? null,
    hostel: order.hostel,
    room: order.room,
    items: order.items ?? [],
    paymentMethod: order.paymentMethod,
    // Legacy "Pending" checkout rows represent an unpaid order, not a
    // provider-pending payment. Surface them consistently as "Unpaid".
    paymentStatus: order.paymentStatus === "Pending" ? "Unpaid" : order.paymentStatus,
    paymentChannel: order.paymentChannel ?? null,
    createdAt: order.createdAt,
    paidAt: order.paidAt ?? null,
    userId:
      typeof order.userId === "object"
        ? order.userId?._id
        : order.userId,
    etaDeadlineAt: order.etaDeadlineAt ?? null,
    deliveredBeforeDeadline: order.deliveredBeforeDeadline ?? null,
    lateByMs: order.lateByMs ?? null,
    etaMinutesUsed: order.etaMinutesUsed ?? null,
    readyAtUsed: order.readyAtUsed ?? null,
    deliveredBy: order.deliveredBy ?? null,
  };

  if (includeCustomer) {
    mapped.customer = {
      id:
        typeof order.userId === "object"
          ? order.userId?._id
          : order.userId,
      name: order.userId?.fullName ?? "—",
      email: order.userId?.email ?? "—",
      phone: order.userId?.phone ?? "—",
    };
  }

  return mapped;
}

module.exports = {
  buildPaymentFilter,
  escapeRegex,
  mapPayment,
  parsePagination,
  paymentSummary,
};
