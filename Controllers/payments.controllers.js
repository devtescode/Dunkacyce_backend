const Order = require("../Models/models/order.model");
const {
  buildPaymentFilter,
  mapPayment,
  paymentSummary,
} = require("../utils/paymentFilters");

exports.getAdminPayments = async (req, res) => {
  try {
    const { filter, pagination } = await buildPaymentFilter(req.query);

    const [payments, total, summary] = await Promise.all([
      Order.find(filter)
        .populate("userId", "fullName email phone")
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      Order.countDocuments(filter),
      paymentSummary(Order, filter),
    ]);

    return res.status(200).json({
      success: true,
      payments: payments.map((order) => mapPayment(order, { includeCustomer: true })),
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total,
        pages: total > 0 ? Math.ceil(total / pagination.limit) : 0,
      },
      summary,
    });
  } catch (err) {
    console.error("ADMIN PAYMENTS ERROR:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Server error",
    });
  }
};
